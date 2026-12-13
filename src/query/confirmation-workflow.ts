import type { CalendarService } from "../calendar/calendar-service";
import { CalendarError, CalendarWriteError } from "../calendar/errors";
import { localDate } from "../calendar/scheduling-policy";
import { durationMinutes, parseTimestamp, validateTimeRange } from "../calendar/time";
import { eventSource, type CalendarEvent, type CreateEventInput } from "../calendar/types";
import type { PendingAction } from "../pending/types";
import { PendingActionError, type PendingActionWorkflow } from "../pending/workflow";
import type { ReminderSync } from "../reminder/sync";
import type { ReminderSyncResult } from "../reminder/types";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import type { CreateEventWorkflow } from "./create-workflow";
import type { ButtonCommand, ConfirmationResponse, ResponseContext } from "./types";

type WriteCalendar = Pick<CalendarService, "calendarId" | "checkConflict" | "createEvent" | "getEvent">;
type CreateAction = Extract<PendingAction, { actionType: "create" }>;
type Execution = { eventId: string; calendarId: string; phase: "prepared" | "dispatched" };

export class ConfirmationWorkflow {
  constructor(
    private readonly allowedUserId: string,
    private readonly repository: Pick<PendingActionRepository, "get" | "findExecutingCreates">,
    private readonly pending: Pick<PendingActionWorkflow, "getWaiting" | "cancel" | "beginExecution" | "recordExecution" | "finishExecution">,
    private readonly getCalendar: () => Promise<WriteCalendar>,
    private readonly drafts: Pick<CreateEventWorkflow, "refreshAfterConflict">,
    private readonly reminders?: Pick<ReminderSync, "syncEvent">,
  ) {}

  async handle(command: ButtonCommand, timezone: string): Promise<ResponseContext> {
    if (command.userId !== this.allowedUserId) return notice("invalid");
    const reference = { id: command.actionId, userId: command.userId, channelId: command.channelId, version: command.version };
    try {
      const current = this.repository.get(reference.id);
      if (!ownsCreate(current, command)) return notice("invalid");
      if (current.status === "COMPLETED" || current.status === "PARTIALLY_COMPLETED") return notice("already_completed");
      if (current.status === "EXECUTING") return notice("unknown");
      if (current.status !== "AWAITING_CONFIRMATION") return notice("invalid");
      const waiting = this.pending.getWaiting(reference);
      if (waiting.actionType !== "create" || waiting.status !== "AWAITING_CONFIRMATION") return notice("invalid");

      if (command.operation === "cancel") {
        this.pending.cancel(reference);
        return { type: "draft_notice", reason: "cancelled" };
      }
      if (command.operation !== "confirm") return notice("invalid");

      const input = buildEventInput(waiting);
      if (!input || localDate(input.startTime, timezone) !== localDate(input.endTime, timezone) ||
          (waiting.payload.localDate && waiting.payload.localDate !== localDate(input.startTime, timezone))) {
        return notice("invalid");
      }
      const range = { start: input.startTime, end: input.endTime };
      let calendar: WriteCalendar;
      let conflicts;
      try {
        calendar = await this.getCalendar();
        conflicts = await calendar.checkConflict(range);
      } catch (error) {
        if (error instanceof CalendarError && error.code === "AUTH") {
          return { type: "event_write_failed", authorization: true };
        }
        return { type: "error", source: "calendar" };
      }
      if (conflicts.length) return await this.drafts.refreshAfterConflict(waiting, range, timezone);

      // The version check and storage of the event identity are part of this single SQLite update.
      const execution: Execution = { eventId: input.eventId, calendarId: calendar.calendarId, phase: "prepared" };
      const claimed = this.pending.beginExecution(reference, execution);
      const dispatched = this.pending.recordExecution(claimed, { ...execution, phase: "dispatched" });
      return await this.insert(dispatched, calendar, input, timezone);
    } catch (error) {
      if (error instanceof PendingActionError) {
        const current = this.repository.get(reference.id);
        if (ownsCreate(current, command)) {
          if (current.status === "COMPLETED" || current.status === "PARTIALLY_COMPLETED") return notice("already_completed");
          if (current.status === "EXECUTING") return notice("unknown");
        }
        return notice("invalid");
      }
      return { type: "error", source: "draft" };
    }
  }

  async recover(): Promise<void> {
    for (const action of this.repository.findExecutingCreates()) {
      if (action.actionType !== "create" || action.userId !== this.allowedUserId) continue;
      const execution = readExecution(action);
      if (!execution) continue;
      try {
        if (execution.phase === "prepared") {
          // A concurrent dispatcher would have to advance the version before sending an insert.
          this.pending.finishExecution(action, "FAILED", { ...execution, errorCode: "NOT_DISPATCHED" });
        } else {
          const input = buildEventInput(action);
          if (!input) continue;
          const calendar = await this.getCalendar();
          if (execution.calendarId !== calendar.calendarId) continue;
          const event = await this.verify(calendar, input);
          if (event) this.finishSuccess(action, event, this.reminders ? reminderFailure("STARTUP_RECOVERY_DEFERRED") : undefined);
        }
      } catch {
        // A failed check or concurrent version change leaves the durable state authoritative.
      }
    }
  }

  private async insert(action: PendingAction, calendar: WriteCalendar, input: CreateEventInput, timezone: string): Promise<ResponseContext> {
    let event: CalendarEvent | null = null;
    try {
      event = await calendar.createEvent(input);
    } catch (error) {
      if (error instanceof CalendarWriteError && error.code !== "WRITE_UNKNOWN") {
        try {
          this.pending.finishExecution(action, "FAILED", {
            eventId: input.eventId, calendarId: calendar.calendarId, errorCode: error.code,
          });
          return { type: "event_write_failed", authorization: error.code === "AUTH_REJECTED" };
        } catch {
          return notice("unknown");
        }
      }
    }
    if (!event || !matchesEvent(event, calendar.calendarId, input)) {
      event = await this.verify(calendar, input);
    }
    if (!event) return notice("unknown");
    let reminders: ReminderSyncResult | undefined;
    if (this.reminders) {
      try {
        reminders = this.reminders.syncEvent(event);
      } catch {
        reminders = reminderFailure("REMINDER_REGISTRATION_FAILED");
      }
    }
    try {
      this.finishSuccess(action, event, reminders);
    } catch {
      return notice("unknown");
    }
    return { type: "event_created", event, timezone, ...(reminders && { reminders }) };
  }

  private async verify(calendar: WriteCalendar, input: CreateEventInput): Promise<CalendarEvent | null> {
    try {
      const event = await calendar.getEvent(input.eventId);
      return event && matchesEvent(event, calendar.calendarId, input) ? event : null;
    } catch {
      return null;
    }
  }

  private finishSuccess(action: PendingAction, event: CalendarEvent, reminders?: ReminderSyncResult): void {
    this.pending.finishExecution(action, reminders?.outcome === "PARTIAL" ? "PARTIALLY_COMPLETED" : "COMPLETED", {
      eventId: event.eventId, calendarId: event.calendarId, outcome: "created", ...(reminders && { reminders }),
    });
  }
}

function reminderFailure(errorCode: string): ReminderSyncResult {
  return { outcome: "PARTIAL", records: [], errorCode };
}

function ownsCreate(action: PendingAction | undefined, command: ButtonCommand): action is CreateAction {
  return !!action && action.actionType === "create" && action.userId === command.userId && action.channelId === command.channelId;
}

function buildEventInput(action: CreateAction): CreateEventInput | undefined {
  const { title, startTime, endTime, pendingClarification, timeHints, durationMinutes: storedDuration } = action.payload;
  const eventId = action.id.replaceAll("-", "").toLowerCase();
  if (!title?.trim() || !startTime || !endTime || pendingClarification || timeHints ||
      !/^[0-9a-f]{32}$/.test(eventId) || !action.channelId.trim()) return undefined;
  try {
    const range = { start: startTime, end: endTime };
    validateTimeRange(range);
    if (storedDuration !== undefined && durationMinutes(range) !== storedDuration) return undefined;
  } catch {
    return undefined;
  }
  return { eventId, title, startTime, endTime, channelId: action.channelId };
}

function readExecution(action: PendingAction): Execution | undefined {
  const value = action.executionResult;
  if (!value || value.eventId !== action.id.replaceAll("-", "").toLowerCase() || typeof value.eventId !== "string" ||
      typeof value.calendarId !== "string" || (value.phase !== "prepared" && value.phase !== "dispatched")) return undefined;
  return { eventId: value.eventId, calendarId: value.calendarId, phase: value.phase };
}

function matchesEvent(event: CalendarEvent, calendarId: string, input: CreateEventInput): boolean {
  return event.eventId === input.eventId && event.calendarId === calendarId && event.title === input.title &&
    parseTimestamp(event.startTime) === parseTimestamp(input.startTime) &&
    parseTimestamp(event.endTime) === parseTimestamp(input.endTime) &&
    event.createdBy === eventSource.createdBy && event.eventType === eventSource.eventType && event.channelId === input.channelId;
}

function notice(reason: Extract<ConfirmationResponse, { type: "confirmation_notice" }>["reason"]): ConfirmationResponse {
  return { type: "confirmation_notice", reason };
}
