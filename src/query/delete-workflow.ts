import { normalizeEventKeyword, type CalendarService } from "../calendar/calendar-service";
import { localDate } from "../calendar/scheduling-policy";
import { CalendarError, CalendarWriteError } from "../calendar/errors";
import type { DeleteEventLookup, DeleteEventSummary } from "../calendar/types";
import type { DeleteEventPayload, JsonObject, PendingAction, WaitingStatus } from "../pending/types";
import { PendingActionError, type PendingActionWorkflow } from "../pending/workflow";
import type { ReminderSync } from "../reminder/sync";
import type { ReminderSyncResult } from "../reminder/types";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import { readOrdinal, readVersion, type DraftTurn } from "./create-workflow";
import { defaultDeleteRange, deleteCriteria, DeleteInputError, prepareDelete, resolveClockRange } from "./delete-input";
import type { DeleteCommand, DeleteResponse, ResponseContext } from "./types";

type DeleteAction = Extract<PendingAction, { actionType: "delete" }>;
type DeleteCalendar = Pick<CalendarService, "searchEventsForDelete" | "getEventForDelete" | "deleteEvent">;
type DeleteOutcome = "deleted" | "already_absent" | "verified_absent";
type DeleteExecution = Pick<DeleteEventSummary, "eventId" | "calendarId" | "etag"> & {
  phase: "dispatched" | "calendar_resolved";
  outcome?: DeleteOutcome;
};

export class DeleteEventWorkflow {
  constructor(
    private readonly getCalendar: () => Promise<DeleteCalendar>,
    private readonly pending: Pick<PendingActionWorkflow, "create" | "update" | "getWaiting" |
      "beginExecution" | "recordExecution" | "reopenDelete" | "finishExecution">,
    private readonly repository: Pick<PendingActionRepository, "findExecutingDeletes">,
    private readonly reminders?: Pick<ReminderSync, "removeEventJobs">,
  ) {}

  async handle(command: DeleteCommand, timezone: string, { message, active }: DraftTurn): Promise<ResponseContext> {
    try {
      if (command.intent === "delete_event" && !active) {
        const { payload, question } = prepareDelete(command, message, timezone);
        return await this.resume(asDelete(this.pending.create(message, { actionType: "delete", payload })),
          timezone, message.receivedAt, question);
      }
      if (!active || active.actionType !== "delete") return { type: "draft_notice", reason: "inactive" };
      const saved = asDelete(this.pending.getWaiting({ ...active, userId: message.userId, channelId: message.channelId }));
      if (saved.pendingSwitch) return { type: "draft_notice", reason: "blocked" };
      const versionText = command.fields.versionText;
      if (versionText && readVersion(versionText) !== saved.version) return { type: "draft_notice", reason: "stale" };
      if (command.intent === "select_event") return await this.select(saved, command, message, timezone);
      const criteria = deleteCriteria(saved.payload);
      const { payload, question } = prepareDelete(command, message, timezone, criteria);
      const current = this.save(saved, payload, "COLLECTING");
      return await this.resume(current, timezone, message.receivedAt, question);
    } catch (error) {
      if (error instanceof DeleteInputError) return { type: "draft_clarification", reason: error.message };
      if (error instanceof PendingActionError) {
        return { type: "draft_notice", reason: error.code === "ACTIVE_EXISTS" ? "blocked" : "stale" };
      }
      return { type: "error", source: error instanceof CalendarError ? "calendar" : "draft" };
    }
  }

  async resume(action: DeleteAction, timezone: string, now: string, question?: string): Promise<ResponseContext> {
    const { searchTimeRange, searchKeyword, pendingSearchTime } = action.payload;
    if (question || pendingSearchTime) {
      return { type: "draft_clarification", reason: question ?? "delete_date_or_time" };
    }
    if (!searchKeyword && !searchTimeRange) return { type: "draft_missing", fields: ["要刪除的行程關鍵字或日期"] };
    const range = searchTimeRange ?? defaultDeleteRange(now, timezone);
    let events;
    try {
      events = await (await this.getCalendar()).searchEventsForDelete(range, searchKeyword);
    } catch {
      return { type: "error", source: "calendar" };
    }
    if (!events.length) {
      this.pending.getWaiting(action);
      return { type: "delete_empty", range, timezone };
    }
    if (events.length === 1) return this.ready(this.saveTarget(action, events[0]), timezone);
    return this.present(this.save(action, { ...action.payload, candidateEvents: events }, "AWAITING_SELECTION"), timezone);
  }

  present(action: DeleteAction, timezone: string): ResponseContext {
    if (action.status === "AWAITING_CONFIRMATION" && action.payload.target) return this.ready(action, timezone);
    if (action.status === "AWAITING_SELECTION" && action.payload.candidateEvents) {
      return { type: "delete_candidates", events: action.payload.candidateEvents, version: action.version, timezone };
    }
    return { type: "draft_clarification", reason: "delete_keyword_or_date" };
  }

  async confirm(action: DeleteAction, timezone: string): Promise<ResponseContext> {
    const target = selectedTarget(action);
    if (!target || action.status !== "AWAITING_CONFIRMATION" || action.pendingSwitch) {
      return { type: "confirmation_notice", reason: "invalid" };
    }

    let calendar: DeleteCalendar;
    let latest: DeleteEventLookup;
    try {
      calendar = await this.getCalendar();
      latest = await calendar.getEventForDelete(target.calendarId, target.eventId);
    } catch (error) {
      return error instanceof CalendarError && error.code === "AUTH" ? deleteNotice("authorization") : { type: "error", source: "calendar" };
    }
    if (latest.status === "ineligible") return this.invalidateTarget(action, "ineligible");
    if (latest.status === "found" && !sameSnapshot(latest.event, target)) {
      return this.ready(this.saveTarget(action, latest.event), timezone, true);
    }

    const { eventId, calendarId, etag } = target;
    const execution: DeleteExecution = { eventId, calendarId, etag, phase: "dispatched" };
    if (latest.status === "absent") {
      const resolved = { ...execution, phase: "calendar_resolved", outcome: "already_absent" } as const;
      const claimed = asDelete(this.pending.beginExecution(action, resolved));
      return this.finishCleanup(claimed, resolved, target, "already_absent", timezone);
    }
    const claimed = asDelete(this.pending.beginExecution(action, execution));
    let result;
    try {
      result = await calendar.deleteEvent(execution);
    } catch (error) {
      if (error instanceof CalendarWriteError && error.code !== "WRITE_UNKNOWN") {
        this.pending.finishExecution(claimed, "FAILED", { ...execution, errorCode: error.code });
        return deleteNotice(error.code === "AUTH_REJECTED" ? "authorization" : "failed");
      }
      return this.verify(claimed, execution, target, calendar, timezone);
    }
    if (result === "deleted") return this.complete(claimed, execution, target, "deleted", timezone);
    // Persist a definitive 412 or not-found response before doing any further network I/O.
    const checked = asDelete(this.pending.recordExecution(claimed, { ...execution, rejection: result }));
    return this.verify(checked, execution, target, calendar, timezone, result);
  }

  async recover(userId: string, timezone: string, notify?: (action: DeleteAction, response: ResponseContext) => Promise<void>): Promise<void> {
    for (const action of this.repository.findExecutingDeletes()) {
      if (action.actionType !== "delete" || action.userId !== userId) continue;
      const target = selectedTarget(action);
      const execution = action.executionResult;
      if (!target || !execution || execution.eventId !== target.eventId || execution.calendarId !== target.calendarId ||
          execution.etag !== target.etag) continue;
      try {
        let response: ResponseContext;
        const { outcome, phase, rejection } = execution;
        const identity = { eventId: target.eventId, calendarId: target.calendarId, etag: target.etag };
        if (phase === "calendar_resolved" && (outcome === "deleted" || outcome === "already_absent" || outcome === "verified_absent")) {
          response = this.finishCleanup(action, { ...identity, phase }, target, outcome, timezone);
        } else if (phase === "dispatched") {
          response = await this.verify(action, { ...identity, phase }, target, await this.getCalendar(), timezone,
            rejection === "changed" || rejection === "check_absence" ? rejection : undefined);
        } else {
          continue;
        }
        if (response.type !== "delete_notice" || (response.reason !== "unknown" && response.reason !== "refresh_unavailable")) {
          await notify?.(action, response);
        }
      } catch {
        // A failed read or concurrent version change leaves the persisted execution available for recovery.
      }
    }
  }

  private async select(action: DeleteAction, command: DeleteCommand, message: DraftTurn["message"], timezone: string): Promise<ResponseContext> {
    const { candidateEvents } = action.payload;
    if ((action.status !== "AWAITING_SELECTION" && action.status !== "AWAITING_CONFIRMATION") || !candidateEvents?.length) {
      return deleteNotice("invalid_selection");
    }
    const { selectionText, keyword, startTime, endTime, endDateText, dayPeriod } = command.fields;
    if (!selectionText && !keyword && !startTime && !endTime && !endDateText && !dayPeriod && !command.dateText) {
      return deleteNotice("invalid_selection");
    }
    const ordinal = selectionText ? readOrdinal(selectionText) : undefined;
    if (selectionText && !ordinal) return deleteNotice("invalid_selection");
    const hasClock = !!(startTime || endTime || dayPeriod);
    const specifiedDate = command.dateText.trim() !== "" || !!endDateText;
    const dateTime = specifiedDate ? prepareDelete(command, message, timezone) : undefined;
    if (dateTime?.question) return { type: "draft_clarification", reason: dateTime.question };
    const matching = candidateEvents.filter((event, index) => {
      if (ordinal && ordinal !== index + 1) return false;
      if (keyword && !normalizeEventKeyword(event.title).includes(normalizeEventKeyword(keyword))) return false;
      const range = dateTime?.payload.searchTimeRange ?? (hasClock
        ? resolveClockRange(localDate(event.startTime, timezone), timezone, startTime, endTime, dayPeriod)
        : undefined);
      if (!range) return true;
      const start = Date.parse(range.start);
      const end = Date.parse(range.end);
      if (hasClock && end - start === 1) return Date.parse(event.startTime) === start;
      return Date.parse(event.startTime) < end && Date.parse(event.endTime) > start;
    });
    if (matching.length !== 1) return deleteNotice("invalid_selection");
    const [selected] = matching;
    let latest;
    try {
      latest = await (await this.getCalendar()).getEventForDelete(selected.calendarId, selected.eventId);
    } catch {
      return { type: "error", source: "calendar" };
    }
    if (latest.status !== "found") return this.invalidateTarget(action, latest.status);
    return this.ready(this.saveTarget(action, latest.event), timezone, !sameSnapshot(selected, latest.event));
  }

  private async verify(action: DeleteAction, execution: DeleteExecution, target: DeleteEventSummary,
    calendar: DeleteCalendar, timezone: string, rejection?: "changed" | "check_absence"): Promise<ResponseContext> {
    let latest;
    try {
      latest = await calendar.getEventForDelete(execution.calendarId, execution.eventId);
    } catch {
      return deleteNotice(rejection === "changed" ? "refresh_unavailable" : "unknown");
    }
    if (latest.status === "absent") {
      return this.complete(action, execution, target, rejection ? "already_absent" : "verified_absent", timezone);
    }
    if (latest.status === "ineligible") {
      this.pending.reopenDelete(action, { actionType: "delete", payload: deleteCriteria(action.payload) }, "COLLECTING");
      return deleteNotice("ineligible");
    }
    if (latest.status === "found" && (!sameSnapshot(target, latest.event) || rejection)) {
      const payload = { ...deleteCriteria(action.payload), targetEventId: latest.event.eventId, target: latest.event };
      const current = this.pending.reopenDelete(action, { actionType: "delete", payload }, "AWAITING_CONFIRMATION");
      return this.ready(asDelete(current), timezone, !sameSnapshot(target, latest.event));
    }
    // A failed or interrupted delete is never replayed during lookup or recovery.
    return deleteNotice("unknown");
  }

  private complete(action: DeleteAction, execution: DeleteExecution, target: DeleteEventSummary,
    outcome: DeleteOutcome, timezone: string): ResponseContext {
    const resolved = { ...execution, phase: "calendar_resolved", outcome } as const;
    const recorded = asDelete(this.pending.recordExecution(action, resolved));
    return this.finishCleanup(recorded, resolved, target, outcome, timezone);
  }

  private finishCleanup(action: DeleteAction, execution: DeleteExecution, target: DeleteEventSummary,
    outcome: DeleteOutcome, timezone: string): ResponseContext {
    let reminders: ReminderSyncResult | undefined;
    try {
      reminders = this.reminders?.removeEventJobs(target.calendarId, target.eventId);
    } catch {
      reminders = { outcome: "PARTIAL", records: [], errorCode: "REMINDER_CANCELLATION_FAILED" };
    }
    const cleanupFailed = reminders?.outcome === "PARTIAL";
    const result: JsonObject = { ...execution, outcome, ...(reminders && { reminders }) };
    this.pending.finishExecution(action, cleanupFailed ? "PARTIALLY_COMPLETED" : "COMPLETED", result);
    return { type: "delete_result", outcome, event: target, cleanupFailed, timezone };
  }

  private invalidateTarget(action: DeleteAction, reason: "ineligible" | "absent"): DeleteResponse {
    this.save(action, deleteCriteria(action.payload), "COLLECTING");
    return deleteNotice(reason);
  }

  private saveTarget(action: DeleteAction, target: DeleteEventSummary): DeleteAction {
    const { candidateEvents } = action.payload;
    return this.save(action, { ...deleteCriteria(action.payload), ...(candidateEvents && { candidateEvents }),
      target, targetEventId: target.eventId }, "AWAITING_CONFIRMATION");
  }

  private ready(action: DeleteAction, timezone: string, changed = false): DeleteResponse {
    const event = selectedTarget(action);
    if (!event) throw new Error("Expected a selected delete target.");
    return { type: "delete_ready", event, changed, timezone,
      controls: { actionId: action.id, version: action.version, kind: "delete" } };
  }

  private save(action: DeleteAction, payload: DeleteEventPayload, status: WaitingStatus): DeleteAction {
    return asDelete(this.pending.update(action, { actionType: "delete", payload }, status));
  }
}

function asDelete(action: PendingAction): DeleteAction {
  if (action.actionType !== "delete") throw new Error("Unexpected draft type.");
  return action;
}

function selectedTarget(action: DeleteAction): DeleteEventSummary | undefined {
  const { target, targetEventId } = action.payload;
  return target && target.eventId === targetEventId && target.calendarId && target.etag ? target : undefined;
}

function sameSnapshot(a: DeleteEventSummary, b: DeleteEventSummary): boolean {
  return a.eventId === b.eventId && a.calendarId === b.calendarId && a.etag === b.etag &&
    a.title === b.title && a.startTime === b.startTime && a.endTime === b.endTime;
}

function deleteNotice(reason: Extract<DeleteResponse, { type: "delete_notice" }>["reason"]): DeleteResponse {
  return { type: "delete_notice", reason };
}
