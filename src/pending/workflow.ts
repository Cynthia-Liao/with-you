import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validateTimeRange } from "../calendar/calendar-service";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import {
  executionOutcomes, isWaiting,
  type ActionDraft, type ActionReference, type ExecutionOutcome, type JsonObject, type PendingAction,
  type PendingActionBase, type WaitingStatus,
} from "./types";

const waitMilliseconds = 5 * 60_000;
const waitingTransitions: Record<WaitingStatus, readonly WaitingStatus[]> = {
  COLLECTING: ["COLLECTING", "AWAITING_SELECTION", "AWAITING_CONFIRMATION"],
  AWAITING_SELECTION: ["AWAITING_SELECTION", "COLLECTING", "AWAITING_CONFIRMATION"],
  AWAITING_CONFIRMATION: ["AWAITING_CONFIRMATION", "COLLECTING"],
};

export class PendingActionError extends Error {
  constructor(readonly code: "ACTIVE_EXISTS" | "NOT_FOUND" | "STALE_VERSION" | "INVALID_STATE" | "INVALID_DRAFT" | "EXPIRED") {
    super(`Pending Action: ${code}.`);
    this.name = "PendingActionError";
  }
}

export class PendingActionWorkflow {
  constructor(private readonly repository: PendingActionRepository, private readonly clock = () => new Date()) {}

  create(owner: Pick<PendingActionBase, "userId" | "channelId">, draft: ActionDraft): PendingAction {
    if (!owner.userId.trim() || !owner.channelId.trim()) {
      throw new PendingActionError("INVALID_DRAFT");
    }
    validateDraft(draft);
    const now = this.clock();
    const timestamp = now.toISOString();
    const action: PendingAction = {
      ...draft,
      id: randomUUID(),
      userId: owner.userId,
      channelId: owner.channelId,
      status: "COLLECTING",
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      expiresAt: deadline(now),
      finishedAt: null,
      executionResult: null,
    };
    if (!this.repository.save(action)) {
      throw new PendingActionError("ACTIVE_EXISTS");
    }
    return action;
  }

  update(reference: ActionReference, draft: ActionDraft, status?: WaitingStatus): PendingAction {
    const now = this.clock();
    const action = this.requireWaiting(reference, now);
    if (action.pendingSwitch) throw new PendingActionError("INVALID_STATE");
    const nextStatus = status ?? action.status;
    if (!waitingTransitions[action.status].includes(nextStatus) || draft.actionType !== action.actionType) {
      throw new PendingActionError("INVALID_STATE");
    }
    validateDraft(draft);
    if (nextStatus === action.status && isDeepStrictEqual(action.payload, draft.payload)) {
      return action;
    }
    return this.updateStored(action, { ...action, ...draft, status: nextStatus, expiresAt: deadline(now) }, now);
  }

  cancel(reference: ActionReference): PendingAction {
    const now = this.clock();
    const action = this.requireWaiting(reference, now);
    return this.updateStored(action, { ...withoutSwitch(action), status: "CANCELLED", expiresAt: null, finishedAt: now.toISOString() }, now);
  }

  getWaiting(reference: ActionReference): PendingAction & { status: WaitingStatus } {
    return this.requireWaiting(reference, this.clock());
  }

  proposeSwitch(reference: ActionReference, request: NonNullable<PendingAction["pendingSwitch"]>): PendingAction {
    const now = this.clock();
    const action = this.requireWaiting(reference, now);
    if (action.pendingSwitch) throw new PendingActionError("INVALID_STATE");
    validateDraft(request.draft);
    return this.updateStored(action, { ...action, pendingSwitch: request, expiresAt: deadline(now) }, now);
  }

  resolveSwitch(reference: ActionReference, switchAction: boolean): PendingAction {
    const now = this.clock();
    const action = this.requireWaiting(reference, now);
    if (!action.pendingSwitch) throw new PendingActionError("INVALID_STATE");
    if (!switchAction) {
      return this.updateStored(action, { ...withoutSwitch(action), expiresAt: deadline(now) }, now);
    }
    const { draft } = action.pendingSwitch;
    // Release the active slot and claim it for the replacement in the same SQLite transaction.
    return this.repository.transaction(() => {
      this.cancel(action);
      return this.create(action, draft);
    });
  }

  reopenDelete(reference: ActionReference, draft: Extract<ActionDraft, { actionType: "delete" }>,
    status: "COLLECTING" | "AWAITING_CONFIRMATION"): PendingAction {
    const now = this.clock();
    const action = this.requireReference(reference);
    if (action.actionType !== "delete" || action.status !== "EXECUTING") {
      throw new PendingActionError("INVALID_STATE");
    }
    validateDraft(draft);
    return this.updateStored(action, { ...action, ...draft, status, expiresAt: deadline(now), executionResult: null }, now);
  }

  beginExecution(reference: ActionReference, executionResult: JsonObject | null = null): PendingAction {
    const now = this.clock();
    const action = this.requireWaiting(reference, now);
    if (action.status !== "AWAITING_CONFIRMATION" || action.pendingSwitch) {
      throw new PendingActionError("INVALID_STATE");
    }
    return this.updateStored(action, { ...action, status: "EXECUTING", expiresAt: null, executionResult }, now);
  }

  recordExecution(reference: ActionReference, executionResult: JsonObject): PendingAction {
    const now = this.clock();
    const action = this.requireReference(reference);
    if (action.status !== "EXECUTING") {
      throw new PendingActionError("INVALID_STATE");
    }
    return this.updateStored(action, { ...action, executionResult }, now);
  }

  finishExecution(reference: ActionReference, status: ExecutionOutcome, executionResult: JsonObject | null = null): PendingAction {
    const now = this.clock();
    const action = this.requireReference(reference);
    if (action.status !== "EXECUTING" || !executionOutcomes.includes(status)) {
      throw new PendingActionError("INVALID_STATE");
    }
    return this.updateStored(action, { ...action, status, executionResult, finishedAt: now.toISOString() }, now);
  }

  expireDue(): PendingAction[] {
    const now = this.clock();
    const due = this.repository.findExpired(now);
    if (!due.length) {
      return [];
    }
    return this.repository.transaction(() => {
      const expired: PendingAction[] = [];
      for (const action of due) {
        const next: PendingAction = {
          ...withoutSwitch(action), status: "EXPIRED", version: action.version + 1,
          updatedAt: now.toISOString(), finishedAt: now.toISOString(),
        };
        if (this.repository.save(next, action.version)) {
          expired.push(next);
        }
      }
      return expired;
    });
  }

  private requireReference(reference: ActionReference): PendingAction {
    const action = this.repository.get(reference.id);
    if (!action || action.userId !== reference.userId || action.channelId !== reference.channelId) {
      throw new PendingActionError("NOT_FOUND");
    }
    if (action.version !== reference.version) {
      throw new PendingActionError("STALE_VERSION");
    }
    return action;
  }

  private requireWaiting(reference: ActionReference, now: Date): PendingAction & { status: WaitingStatus } {
    const action = this.requireReference(reference);
    if (!isWaiting(action.status)) {
      throw new PendingActionError("INVALID_STATE");
    }
    if (action.expiresAt !== null && now.getTime() >= Date.parse(action.expiresAt)) {
      throw new PendingActionError("EXPIRED");
    }
    return { ...action, status: action.status };
  }

  private updateStored(previous: PendingAction, next: PendingAction, now: Date): PendingAction {
    const updated = { ...next, version: previous.version + 1, updatedAt: now.toISOString() };
    if (!this.repository.save(updated, previous.version)) {
      throw new PendingActionError("STALE_VERSION");
    }
    return updated;
  }
}

function withoutSwitch(action: PendingAction): PendingAction {
  const { pendingSwitch, ...retained } = action;
  return retained;
}

function deadline(now: Date): string {
  return new Date(now.getTime() + waitMilliseconds).toISOString();
}

function validateDraft(draft: ActionDraft): void {
  if (draft.actionType !== "create") {
    const { searchTimeRange, target, targetEventId } = draft.payload;
    if (searchTimeRange) validateTimeRange(searchTimeRange);
    if (target && (target.eventId !== targetEventId || !target.eventId || !target.calendarId || !target.etag)) {
      throw new PendingActionError("INVALID_DRAFT");
    }
    return;
  }
  const { startTime, endTime, durationMinutes } = draft.payload;
  if (durationMinutes !== undefined && (!Number.isFinite(durationMinutes) || durationMinutes <= 0)) {
    throw new PendingActionError("INVALID_DRAFT");
  }
  if (startTime !== undefined && endTime !== undefined) {
    try {
      const { start, end } = validateTimeRange({ start: startTime, end: endTime });
      if (durationMinutes !== undefined && (end - start) / 60_000 !== durationMinutes) {
        throw new PendingActionError("INVALID_DRAFT");
      }
    } catch {
      throw new PendingActionError("INVALID_DRAFT");
    }
  }
}
