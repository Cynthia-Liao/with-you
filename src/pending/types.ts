import type { DeleteEventSummary, TimeRange } from "../calendar/types";

export const waitingStatuses = ["COLLECTING", "AWAITING_SELECTION", "AWAITING_CONFIRMATION"] as const;
export const activeStatuses = [...waitingStatuses, "EXECUTING"] as const;
export const executionOutcomes = ["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"] as const;
export const pendingStatuses = [...activeStatuses, ...executionOutcomes, "CANCELLED", "EXPIRED"] as const;

export type WaitingStatus = typeof waitingStatuses[number];
export type ActiveStatus = typeof activeStatuses[number];
export type ExecutionOutcome = typeof executionOutcomes[number];
export type PendingStatus = typeof pendingStatuses[number];

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export interface CreateEventPayload {
  title?: string;
  startTime?: string;
  endTime?: string;
  durationMinutes?: number;
  preferredTimeRange?: TimeRange;
  candidateSlots?: TimeRange[];
  pendingClarification?: JsonObject;
  localDate?: string;
  timeHints?: CreateTimeHints;
  conflictSearchRange?: TimeRange;
}

export interface CreateTimeHints {
  startTime?: string;
  endTime?: string;
  preferredStart?: string;
  preferredEnd?: string;
  dayPeriod?: "上午" | "下午";
}

export interface DeleteEventPayload {
  searchKeyword?: string;
  searchTimeRange?: TimeRange;
  pendingSearchTime?: Pick<CreateTimeHints, "startTime" | "endTime" | "dayPeriod"> & { localDate?: string; endDate?: string };
  candidateEvents?: DeleteEventSummary[];
  targetEventId?: string;
  target?: DeleteEventSummary;
}

export type ActionDraft =
  | { actionType: "create"; payload: CreateEventPayload }
  | { actionType: "delete"; payload: DeleteEventPayload };

export interface PendingActionBase {
  id: string;
  userId: string;
  channelId: string;
  status: PendingStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  finishedAt: string | null;
  executionResult: JsonObject | null;
  pendingSwitch?: { draft: ActionDraft; requestedAt: string; question?: string };
}

export type PendingAction = PendingActionBase & ActionDraft;
export type ActionReference = Pick<PendingActionBase, "id" | "userId" | "channelId" | "version">;

export function isWaiting(status: PendingStatus): status is WaitingStatus {
  return waitingStatuses.some((waiting) => waiting === status);
}

export function isActive(status: PendingStatus): status is ActiveStatus {
  return activeStatuses.some((active) => active === status);
}
