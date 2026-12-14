import { parseTimestamp } from "../calendar/time";
import { eventSource, type CalendarEvent } from "../calendar/types";
import { ChannelNotificationError, type ChannelNotifier } from "../discord/notification-service";
import type { ResponseGenerator } from "../llm/response-generator";
import type { ReminderRepository } from "../storage/reminder-repository";
import { executionGraceMs } from "./sync-policy";
import { reminderJobKey, reminderTypes, type ReminderDelivery, type ReminderJob } from "./types";

const offset = { BEFORE_START: 10 * 60_000, AT_START: 0 };

export class ReminderService {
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

  async execute(job: ReminderJob, reconcile?: (event: CalendarEvent | null) => void): Promise<void> {
    const scheduledAt = Date.parse(job.scheduledAt);
    if (this.clock() < scheduledAt) return;
    const record = this.repository.findByKey(job);
    if (!record || record.status !== "PENDING" || !this.repository.claim(record.id)) return;
    if (this.clock() - scheduledAt > executionGraceMs) {
      this.repository.finish(record.id, { status: "CANCELLED", errorCode: "MISSED_DEADLINE" });
      return;
    }

    let event: CalendarEvent | null;
    try {
      event = await this.getEvent(job.calendarId, job.eventId);
      if (event && (event.calendarId !== job.calendarId || event.eventId !== job.eventId)) {
        throw new Error("Unexpected Calendar event identity.");
      }
    } catch {
      this.repository.finish(record.id, { status: "FAILED", errorCode: "CALENDAR_LOOKUP_FAILED" });
      return;
    }
    if (event && eligible(event) && parseTimestamp(event.startTime) === Date.parse(job.eventStartTime)) {
      this.repository.finish(record.id, await this.deliver(job, record.id, event, scheduledAt));
      return;
    }
    const invalid = !event ? "EVENT_NOT_FOUND" : eligible(event) ? "EVENT_CHANGED" : "EVENT_INELIGIBLE";
    this.repository.finish(record.id, { status: "CANCELLED", errorCode: invalid });
    reconcile?.(event);
  }

  private async deliver(
    job: ReminderJob, recordId: string, event: CalendarEvent & { channelId: string }, scheduledAt: number,
  ): Promise<ReminderDelivery> {
    const tooLate = () => this.clock() - scheduledAt > executionGraceMs;
    if (tooLate()) return { status: "CANCELLED", errorCode: "MISSED_DEADLINE" };
    let content: string;
    try {
      content = await this.generator.generate({
        type: "reminder", title: event.title, startTime: job.eventStartTime, reminderType: job.reminderType,
        minutesUntilStart: Math.max(0, Math.ceil((Date.parse(job.eventStartTime) - this.clock()) / 60_000)),
        timezone: this.timezone,
      });
    } catch {
      return { status: "FAILED", errorCode: "REMINDER_FORMAT_FAILED" };
    }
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
