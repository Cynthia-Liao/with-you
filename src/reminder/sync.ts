import { eventSource, type CalendarEvent } from "../calendar/types";
import type { ReminderRepository } from "../storage/reminder-repository";
import type { Scheduler } from "./scheduler";
import type { ReminderService } from "./service";
import type { ReminderJob, ReminderRegistration, ReminderSyncResult } from "./types";

export class ReminderSync {
  constructor(
    private readonly repository: Pick<ReminderRepository, "savePending" | "setRegistrationError">,
    private readonly scheduler: Pick<Scheduler, "schedule">,
    private readonly service: Pick<ReminderService, "plan" | "execute">,
  ) {}

  syncEvent(event: CalendarEvent): ReminderSyncResult {
    const records = this.service.plan(event).map(({ job, past }): ReminderRegistration => past
      ? { reminderType: job.reminderType, status: "SKIPPED_PAST", recordId: null, errorCode: null }
      : this.register(job));
    if (!records.length && event.createdBy === eventSource.createdBy) {
      return { outcome: "PARTIAL", records, errorCode: "EVENT_INELIGIBLE" };
    }
    return { outcome: records.some((record) => record.status === "FAILED") ? "PARTIAL" : "COMPLETE", records, errorCode: null };
  }

  private register(job: ReminderJob): ReminderRegistration {
    let recordId: string | null = null;
    try {
      const record = this.repository.savePending(job, job.scheduledAt);
      recordId = record.id;
      if (record.status === "SENT" || record.status === "SENDING") {
        return { reminderType: job.reminderType, status: "ALREADY_HANDLED", recordId, errorCode: null };
      }
      if (record.status !== "PENDING") {
        return { reminderType: job.reminderType, status: "FAILED", recordId, errorCode: record.errorCode ?? "REMINDER_INACTIVE" };
      }
      this.scheduler.schedule(job.key, Date.parse(record.scheduledAt), () => this.service.execute(job));
      if (record.errorCode !== null) this.saveRegistrationError(recordId, null);
      return { reminderType: job.reminderType, status: "SCHEDULED", recordId, errorCode: null };
    } catch {
      const errorCode = recordId ? "SCHEDULER_REGISTRATION_FAILED" : "REMINDER_STORAGE_FAILED";
      if (recordId) this.saveRegistrationError(recordId, errorCode);
      return { reminderType: job.reminderType, status: "FAILED", recordId, errorCode };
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
