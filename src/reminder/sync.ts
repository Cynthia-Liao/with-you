import type { CalendarService } from "../calendar/calendar-service";
import { CalendarError } from "../calendar/errors";
import { eventSource, type CalendarEvent, type TimeRange } from "../calendar/types";
import { DatabaseBusyError } from "../storage/database-client";
import type { ReminderRepository } from "../storage/reminder-repository";
import { SchedulerStateError, type Scheduler } from "./scheduler";
import type { ReminderService } from "./service";
import { executionGraceMs } from "./sync-policy";
import { reminderJobKey, type ReminderJob, type ReminderRecord, type ReminderRegistration, type ReminderSyncResult } from "./types";

type SyncCalendar = Pick<CalendarService, "calendarId" | "listEvents" | "getEvent">;
interface RangeSyncResult { complete: boolean; retryable: boolean }

export class ReminderSync {
  private rangeTail = Promise.resolve();
  private readonly ranges = new Map<string, Promise<RangeSyncResult>>();
  private touched: { calendarId: string; events: Set<string> } | undefined;

  constructor(
    private readonly repository: Pick<ReminderRepository, "savePending" | "setRegistrationError" |
      "findPending" | "cancelPending" | "reopenIfInvalidated">,
    private readonly scheduler: Pick<Scheduler, "schedule" | "cancel" | "has">,
    private readonly service: Pick<ReminderService, "plan" | "execute"> & Partial<Pick<ReminderService, "markEventDeleted">>,
    private readonly clock = Date.now,
  ) {}

  syncEvent(event: CalendarEvent): ReminderSyncResult {
    const result = this.syncVerifiedEvent(event.calendarId, event.eventId, event);
    return result.outcome === "COMPLETE" && !result.records.length && event.createdBy === eventSource.createdBy
      ? { outcome: "PARTIAL", records: [], errorCode: "EVENT_INELIGIBLE" }
      : result;
  }

  removeEventJobs(calendarId: string, eventId: string): ReminderSyncResult {
    this.service.markEventDeleted?.(calendarId, eventId);
    return this.syncVerifiedEvent(calendarId, eventId, null);
  }

  syncRange(calendar: SyncCalendar, range: TimeRange): Promise<RangeSyncResult> {
    const key = JSON.stringify([calendar.calendarId, range.start, range.end]);
    const running = this.ranges.get(key);
    if (running) return running;
    const work = this.rangeTail.then(() => this.reconcileRange(calendar, range))
      .finally(() => this.ranges.delete(key));
    this.ranges.set(key, work);
    this.rangeTail = work.then(() => {}, () => {});
    return work;
  }

  private async reconcileRange(calendar: SyncCalendar, range: TimeRange): Promise<RangeSyncResult> {
    const changed = new Set<string>();
    this.touched = { calendarId: calendar.calendarId, events: changed };
    try {
      const pending = this.repository.findPending(calendar.calendarId);
      // Expiration depends only on the clock. Calendar-driven changes wait for every page.
      for (const record of pending) this.cancelIfMissed(record);
      const events = await calendar.listEvents(range);
      const listed = new Map(events.filter((event) => event.calendarId === calendar.calendarId)
        .map((event) => [event.eventId, event]));
      const result = { complete: true, retryable: false };
      const missing = new Set<string>();
      for (const record of pending) {
        if (changed.has(record.eventId)) continue;
        this.cancelIfMissed(record);
        if (!listed.has(record.eventId)) missing.add(record.eventId);
      }
      for (const event of listed.values()) {
        if (!changed.has(event.eventId) && this.reconcile(event.calendarId, event.eventId, event).outcome === "PARTIAL") {
          result.complete = false;
        }
      }
      for (const eventId of missing) {
        if (changed.has(eventId)) continue;
        try {
          const event = await calendar.getEvent(eventId, true);
          if (changed.has(eventId)) continue;
          if (event && (event.calendarId !== calendar.calendarId || event.eventId !== eventId)) {
            result.complete = false;
            continue;
          }
          if (this.reconcile(calendar.calendarId, eventId, event).outcome === "PARTIAL") result.complete = false;
        } catch (error) {
          result.complete = false;
          result.retryable ||= error instanceof CalendarError && error.retryable;
        }
      }
      return result;
    } finally {
      this.touched = undefined;
    }
  }

  private syncVerifiedEvent(calendarId: string, eventId: string, event: CalendarEvent | null): ReminderSyncResult {
    // A slow list or GET from a range pass must not overwrite a concurrent live observation.
    if (this.touched?.calendarId === calendarId) this.touched.events.add(eventId);
    return this.reconcile(calendarId, eventId, event);
  }

  private reconcile(calendarId: string, eventId: string, event: CalendarEvent | null): ReminderSyncResult {
    const plan = event ? this.service.plan(event) : [];
    const activeKeys = new Set(plan.map(({ job }) => job.key));
    let pending;
    try {
      pending = retryOnce(() => this.repository.findPending(calendarId, eventId), isBusy);
    } catch {
      return { outcome: "PARTIAL", records: [], errorCode: "REMINDER_STORAGE_FAILED" };
    }
    let cancellationFailed = false;
    for (const record of pending) {
      try {
        if (activeKeys.has(reminderJobKey(record))) {
          this.cancelIfMissed(record);
        } else {
          const code = !event ? "EVENT_NOT_FOUND" : !plan.length ? "EVENT_INELIGIBLE" : "EVENT_CHANGED";
          this.cancel(record, code);
        }
      } catch {
        cancellationFailed = true;
      }
    }
    if (cancellationFailed) return { outcome: "PARTIAL", records: [], errorCode: "REMINDER_CANCELLATION_FAILED" };

    const records = plan.map(({ job, past }): ReminderRegistration => past
      ? { reminderType: job.reminderType, status: "SKIPPED_PAST", recordId: null, errorCode: null }
      : this.register(job));
    return {
      outcome: records.some((record) => record.status === "FAILED") ? "PARTIAL" : "COMPLETE",
      records, errorCode: null,
    };
  }

  private cancelIfMissed(record: ReminderRecord): void {
    const lateBy = this.clock() - Date.parse(record.scheduledAt);
    if (lateBy <= 0 || (lateBy <= executionGraceMs && this.scheduler.has(reminderJobKey(record)))) return;
    this.cancel(record, "MISSED_DEADLINE");
  }

  private cancel(record: ReminderRecord, code: string): void {
    // Keep the record retryable if job cancellation fails.
    retryOnce(() => this.scheduler.cancel(reminderJobKey(record)), (error) => !(error instanceof SchedulerStateError));
    retryOnce(() => this.repository.cancelPending(record.id, code), isBusy);
  }

  private register(job: ReminderJob): ReminderRegistration {
    const { reminderType } = job;
    let record: ReminderRecord;
    let pending: boolean;
    try {
      record = retryOnce(() => this.repository.savePending(job, job.scheduledAt), isBusy);
      if (record.status === "SENT" || record.status === "SENDING") {
        return { reminderType, status: "ALREADY_HANDLED", recordId: record.id, errorCode: null };
      }
      pending = record.status === "PENDING" || (record.status === "CANCELLED" &&
        retryOnce(() => this.repository.reopenIfInvalidated(record.id), isBusy));
    } catch {
      return { reminderType, status: "FAILED", recordId: null, errorCode: "REMINDER_STORAGE_FAILED" };
    }
    const recordId = record.id;
    if (!pending) {
      return { reminderType, status: "FAILED", recordId, errorCode: record.errorCode ?? "REMINDER_INACTIVE" };
    }
    try {
      if (!this.scheduler.has(job.key)) {
        retryOnce(() => this.scheduler.schedule(job.key, Date.parse(record.scheduledAt), () =>
          this.service.execute(job, (current) => {
            if (this.syncVerifiedEvent(job.calendarId, job.eventId, current).outcome === "PARTIAL") {
              console.error("Reminder resynchronization was incomplete.");
            }
          })), (error) => !(error instanceof SchedulerStateError));
      }
      if (record.errorCode !== null) this.saveRegistrationError(recordId, null);
      return { reminderType, status: "SCHEDULED", recordId, errorCode: null };
    } catch {
      const errorCode = "SCHEDULER_REGISTRATION_FAILED";
      this.saveRegistrationError(recordId, errorCode);
      return { reminderType, status: "FAILED", recordId, errorCode };
    }
  }

  private saveRegistrationError(recordId: string, code: string | null): void {
    try {
      this.repository.setRegistrationError(recordId, code);
    } catch {
      console.error("Reminder registration status could not be saved.");
    }
  }
}

function retryOnce<T>(operation: () => T, transient: (error: unknown) => boolean): T {
  try {
    return operation();
  } catch (error) {
    if (!transient(error)) throw error;
    return operation();
  }
}

function isBusy(error: unknown): boolean {
  return error instanceof DatabaseBusyError;
}
