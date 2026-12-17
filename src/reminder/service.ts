import { parseTimestamp } from "../calendar/time";
import { eventSource, type CalendarEvent } from "../calendar/types";
import { ChannelNotificationError, type ChannelNotifier } from "../discord/notification-service";
import type { ResponseGenerator } from "../llm/response-generator";
import type { ReminderRepository } from "../storage/reminder-repository";
import { executionGraceMs } from "./sync-policy";
import { reminderJobKey, reminderTypes, type ReminderDelivery, type ReminderJob } from "./types";

const offset = { BEFORE_START: 10 * 60_000, AT_START: 0 };

type ReminderExecution = { deleted: boolean };

export class ReminderService {
  private readonly executions = new Map<ReminderJob, ReminderExecution>();
  constructor(
    private readonly repository: Pick<ReminderRepository, "findByKey" | "claim" | "finish">,
    private readonly getEvent: (calendarId: string, eventId: string) => Promise<CalendarEvent | null>,
    private readonly generator: Pick<ResponseGenerator, "generate">,
    private readonly notify: ChannelNotifier,
    private readonly timezone: string,
    private readonly clock = Date.now,
  ) {}

  plan(event: CalendarEvent): { job: ReminderJob; past: boolean }[] {
    if (!eligible(event)) return [];
    const start = parseTimestamp(event.startTime);
    const eventStartTime = new Date(start).toISOString();
    const { calendarId, eventId } = event;
    const now = this.clock();
    return reminderTypes.map((reminderType) => {
      const at = start - offset[reminderType];
      const key = { calendarId, eventId, eventStartTime, reminderType };
      const job = { ...key, key: reminderJobKey(key), scheduledAt: new Date(at).toISOString() };
      return { job, past: at < now };
    });
  }

  markEventDeleted(calendarId: string, eventId: string): void {
    for (const [job, execution] of this.executions) {
      if (job.calendarId === calendarId && job.eventId === eventId) execution.deleted = true;
    }
  }

  async execute(job: ReminderJob, reconcile?: (event: CalendarEvent | null) => void): Promise<void> {
    const scheduledAt = Date.parse(job.scheduledAt);
    if (this.clock() < scheduledAt) return;
    const record = this.repository.findByKey(job);
    if (!record || record.status !== "PENDING" || !this.repository.claim(record.id)) return;
    if (this.clock() - scheduledAt > executionGraceMs) {
      this.repository.finish(record.id, { status: "CANCELLED", errorCode: "MISSED_DEADLINE" });
      return;
    }

    const execution = { deleted: false };
    this.executions.set(job, execution);
    try {
      await this.executeClaimed(job, record.id, scheduledAt, execution, reconcile);
    } finally {
      this.executions.delete(job);
    }
  }

  private async executeClaimed(job: ReminderJob, recordId: string, scheduledAt: number, execution: ReminderExecution,
    reconcile?: (event: CalendarEvent | null) => void): Promise<void> {
    let event: CalendarEvent | null;
    try {
      event = await this.getEvent(job.calendarId, job.eventId);
      if (event && (event.calendarId !== job.calendarId || event.eventId !== job.eventId)) {
        throw new Error("Unexpected Calendar event identity.");
      }
    } catch {
      this.repository.finish(recordId, execution.deleted
        ? { status: "CANCELLED", errorCode: "EVENT_NOT_FOUND" }
        : { status: "FAILED", errorCode: "CALENDAR_LOOKUP_FAILED" });
      return;
    }
    if (execution.deleted) {
      this.repository.finish(recordId, { status: "CANCELLED", errorCode: "EVENT_NOT_FOUND" });
      return;
    }
    if (event && eligible(event) && parseTimestamp(event.startTime) === Date.parse(job.eventStartTime)) {
      this.repository.finish(recordId, await this.deliver(job, recordId, event, scheduledAt, execution));
      return;
    }
    const invalid = !event ? "EVENT_NOT_FOUND" : eligible(event) ? "EVENT_CHANGED" : "EVENT_INELIGIBLE";
    this.repository.finish(recordId, { status: "CANCELLED", errorCode: invalid });
    reconcile?.(event);
  }

  private async deliver(
    job: ReminderJob, recordId: string, event: CalendarEvent & { channelId: string }, scheduledAt: number,
    execution: ReminderExecution,
  ): Promise<ReminderDelivery> {
    const tooLate = () => this.clock() - scheduledAt > executionGraceMs;
    if (tooLate()) return { status: "CANCELLED", errorCode: "MISSED_DEADLINE" };
    let content: string;
    try {
      const now = this.clock();
      content = await this.generator.generate({
        type: "reminder", title: event.title, startTime: job.eventStartTime, reminderType: job.reminderType,
        minutesUntilStart: Math.max(0, Math.ceil((Date.parse(job.eventStartTime) - now) / 60_000)),
        timezone: this.timezone,
      }, { now });
    } catch {
      return { status: "FAILED", errorCode: "REMINDER_FORMAT_FAILED" };
    }
    if (execution.deleted) return { status: "CANCELLED", errorCode: "EVENT_NOT_FOUND" };
    if (tooLate()) return { status: "CANCELLED", errorCode: "MISSED_DEADLINE" };
    try {
      const nonce = Buffer.from(recordId.replaceAll("-", ""), "hex").toString("base64url");
      await this.notify(event.channelId, content, nonce);
    } catch (error) {
      return { status: "FAILED", errorCode: error instanceof ChannelNotificationError ? error.code : "DISCORD_DELIVERY_UNKNOWN" };
    }
    return { status: "SENT", sentAt: new Date(this.clock()).toISOString() };
  }
}

function eligible(event: CalendarEvent): event is CalendarEvent & { channelId: string } {
  const start = parseTimestamp(event.startTime);
  const end = parseTimestamp(event.endTime);
  return event.createdBy === eventSource.createdBy && !!event.calendarId.trim() && !!event.eventId.trim() &&
    Number.isFinite(start) && Number.isFinite(end) && start < end && event.channelId !== null &&
    /^[1-9]\d{0,19}$/.test(event.channelId) && BigInt(event.channelId) <= (2n ** 64n) - 1n;
}
