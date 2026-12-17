import type { calendar_v3 } from "googleapis";
import { CalendarError, CalendarWriteError } from "./errors";
import type { GoogleCalendarClient } from "./google-calendar-client";
import { eventSource, type CalendarEvent, type CreateEventInput, type DeleteEventInput, type DeleteEventLookup, type DeleteEventResult, type DeleteEventSummary, type TimeRange } from "./types";
import { durationMilliseconds, mergeBusy, parseTimestamp, subtractBusy, validateTimeRange } from "./time";
export { validateTimeRange } from "./time";

export class CalendarService {
  constructor(
    private readonly client: Pick<GoogleCalendarClient, "listEventsPage"> &
      Partial<Pick<GoogleCalendarClient, "listBusy" | "insertEvent" | "getEvent" | "deleteEvent">>,
    readonly calendarId: string,
  ) {}

  async createEvent(input: CreateEventInput): Promise<CalendarEvent> {
    validateEventId(input.eventId);
    if (!input.title.trim() || !input.channelId.trim()) {
      throw new CalendarError("RANGE", "Event title and source channel are required.");
    }
    validateTimeRange({ start: input.startTime, end: input.endTime });
    if (!this.client.insertEvent) throw new CalendarWriteError("WRITE_REJECTED");
    const inserted = await this.client.insertEvent(this.calendarId, {
      id: input.eventId, summary: input.title,
      start: { dateTime: input.startTime }, end: { dateTime: input.endTime },
      extendedProperties: { private: { ...eventSource, channelId: input.channelId } },
    });
    try {
      const event = toCalendarEvent(this.calendarId, inserted);
      if (event) return event;
    } catch {
      // Google accepted the request, so an invalid response needs verification.
    }
    throw new CalendarWriteError("WRITE_UNKNOWN");
  }

  async getEvent(eventId: string, confirmCalendarAccess = false): Promise<CalendarEvent | null> {
    if (!eventId.trim()) throw new CalendarError("RANGE", "Google Calendar event ID is required.");
    if (!this.client.getEvent) throw new CalendarError("API", "Google Calendar event lookup is unavailable.");
    const response = confirmCalendarAccess
      ? await this.client.getEvent(this.calendarId, eventId, true)
      : await this.client.getEvent(this.calendarId, eventId);
    return response ? toCalendarEvent(this.calendarId, response) ?? null : null;
  }

  async searchEventsForDelete(range: TimeRange, keyword?: string): Promise<DeleteEventSummary[]> {
    const search = normalizeEventKeyword(keyword ?? "");
    const { start, end } = validateTimeRange(range);
    const matches = await this.listMatchingEvents(range, (source) => {
      const event = toDeleteSummary(this.calendarId, source);
      if (!event || (end - start === 1 && Date.parse(event.startTime) !== start)) return undefined;
      return normalizeEventKeyword(event.title).includes(search) ? event : undefined;
    });
    const unique = [...new Map(matches.map((event) => [event.eventId, event])).values()];
    return unique.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
  }

  async getEventForDelete(calendarId: string, eventId: string): Promise<DeleteEventLookup> {
    if (calendarId !== this.calendarId || !eventId.trim() || !this.client.getEvent) {
      throw new CalendarError("API", "Delete target lookup is unavailable.");
    }
    const source = await this.client.getEvent(calendarId, eventId, "write");
    if (!source) return { status: "absent" };
    if (source.id !== eventId) throw new CalendarError("API", "Google Calendar returned a different event.");
    if (source.status === "cancelled") return { status: "absent" };
    const event = toDeleteSummary(calendarId, source);
    return event ? { status: "found", event } : { status: "ineligible" };
  }

  async deleteEvent(input: DeleteEventInput): Promise<DeleteEventResult> {
    if (input.calendarId !== this.calendarId || !input.eventId.trim() ||
        !validDeleteEtag(input.etag) || !this.client.deleteEvent) {
      throw new CalendarWriteError("WRITE_REJECTED");
    }
    return this.client.deleteEvent(input);
  }

  async checkConflict(range: TimeRange): Promise<TimeRange[]> {
    return this.busyWithin(range);
  }

  async findAvailableSlots(range: TimeRange, duration: number): Promise<{ slots: TimeRange[]; busy: TimeRange[] }> {
    const minimum = durationMilliseconds(duration);
    const busy = await this.busyWithin(range);
    const slots = subtractBusy(range, busy).filter((slot) => {
      const { start, end } = validateTimeRange(slot);
      return end - start >= minimum;
    });
    return { slots, busy };
  }

  private async busyWithin(range: TimeRange): Promise<TimeRange[]> {
    validateTimeRange(range);
    if (!this.client.listBusy) {
      throw new CalendarError("API", "Google Calendar busy lookup is unavailable.");
    }
    return mergeBusy(await this.client.listBusy(this.calendarId, range), range);
  }

  async listEvents(range: TimeRange): Promise<CalendarEvent[]> {
    return this.listMatchingEvents(range, (source) => toCalendarEvent(this.calendarId, source));
  }

  private async listMatchingEvents<T extends Pick<CalendarEvent, "startTime" | "endTime">>(
    range: TimeRange, normalize: (source: calendar_v3.Schema$Event) => T | undefined,
  ): Promise<T[]> {
    const { start, end } = validateTimeRange(range);

    // Google ignores fractional seconds on list bounds. Round outward, then filter at millisecond precision.
    const query = {
      start: new Date(Math.floor(start / 1_000) * 1_000).toISOString(),
      end: new Date(Math.ceil(end / 1_000) * 1_000).toISOString(),
    };
    const events: T[] = [];
    const pageTokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      const page = await this.client.listEventsPage(this.calendarId, query, pageToken);
      for (const source of page.items ?? []) {
        const event = normalize(source);
        if (event && Date.parse(event.startTime) < end && Date.parse(event.endTime) > start) {
          events.push(event);
        }
      }
      pageToken = page.nextPageToken || undefined;
      if (pageToken) {
        if (pageTokens.has(pageToken)) {
          throw new CalendarError("API", "Google Calendar returned a repeated page token.");
        }
        pageTokens.add(pageToken);
      }
    } while (pageToken);

    return events.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
  }
}

function validateEventId(eventId: string): void {
  if (!/^[0-9a-v]{5,1024}$/.test(eventId)) {
    throw new CalendarError("RANGE", "Invalid Google Calendar event ID.");
  }
}

function toCalendarEvent(calendarId: string, event: calendar_v3.Schema$Event): CalendarEvent | undefined {
  if (event.status === "cancelled" || event.endTimeUnspecified || !event.start?.dateTime || !event.end?.dateTime) {
    return undefined;
  }
  const start = parseTimestamp(event.start.dateTime);
  const end = parseTimestamp(event.end.dateTime);
  const updated = parseTimestamp(event.updated);
  if (!event.id || !Number.isFinite(start) || !Number.isFinite(end) || end < start || !Number.isFinite(updated)) {
    throw new CalendarError("API", "Google Calendar returned an invalid timed event.");
  }
  const properties = event.extendedProperties?.private;
  return {
    eventId: event.id,
    calendarId,
    title: event.summary ?? "",
    startTime: new Date(start).toISOString(),
    endTime: new Date(end).toISOString(),
    createdBy: properties?.createdBy ?? null,
    eventType: properties?.eventType ?? null,
    channelId: properties?.channelId ?? null,
    updatedAt: new Date(updated).toISOString(),
  };
}

export function normalizeEventKeyword(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

function validDeleteEtag(etag: string | null | undefined): etag is string {
  return typeof etag === "string" && etag.endsWith('"') && /^"[^"\u0000-\u0020\u007f]+"$/.test(etag);
}

function toDeleteSummary(calendarId: string, source: calendar_v3.Schema$Event): DeleteEventSummary | undefined {
  if (source.recurringEventId || source.originalStartTime || source.recurrence?.length ||
      !validDeleteEtag(source.etag)) return undefined;
  const event = toCalendarEvent(calendarId, source);
  if (!event || event.startTime === event.endTime) return undefined;
  const { eventId, title, startTime, endTime } = event;
  return { calendarId, eventId, title, startTime, endTime, etag: source.etag };
}
