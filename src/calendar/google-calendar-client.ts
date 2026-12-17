import { google, type calendar_v3 } from "googleapis";
import type { CalendarConfig } from "./config";
import { CalendarError, CalendarWriteError } from "./errors";
import { allowsEventWrites, loadCalendarAuth } from "./oauth";
import type { DeleteEventInput, DeleteEventResult, TimeRange } from "./types";
import { validateTimeRange } from "./time";

export class GoogleCalendarClient {
  constructor(
    private readonly events: Pick<calendar_v3.Resource$Events, "list"> &
      Partial<Pick<calendar_v3.Resource$Events, "insert" | "get" | "delete">>,
    private readonly freebusy?: Pick<calendar_v3.Resource$Freebusy, "query">,
    private readonly writeAuthorized = true,
  ) {}

  async insertEvent(calendarId: string, requestBody: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event> {
    if (!this.writeAuthorized) throw new CalendarWriteError("AUTH_REJECTED");
    if (!this.events.insert) throw new CalendarWriteError("WRITE_REJECTED");
    try {
      const { data } = await this.events.insert({ calendarId, requestBody }, { retry: false });
      return data;
    } catch (error) {
      const status = statusOf(error);
      const failure = error as { response?: { data?: { error?: string | { errors?: { reason?: string }[] } } } };
      const code = failure?.response?.data?.error;
      if (status === 403 && typeof code === "object" && code?.errors?.some(({ reason }) =>
        ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "calendarUsageLimitsExceeded"].includes(reason ?? ""))) {
        throw new CalendarWriteError("WRITE_REJECTED");
      }
      if (status === 401 || status === 403 || code === "invalid_grant" || code === "invalid_client") {
        throw new CalendarWriteError("AUTH_REJECTED");
      }
      if ([400, 404, 405, 410, 412, 422, 429].some((rejection) => rejection === status)) {
        throw new CalendarWriteError("WRITE_REJECTED");
      }
      // A duplicate ID, a transport interruption, or a server error needs a GET by the same ID.
      throw new CalendarWriteError("WRITE_UNKNOWN");
    }
  }

  async deleteEvent(input: DeleteEventInput): Promise<DeleteEventResult> {
    if (!this.writeAuthorized) throw new CalendarWriteError("AUTH_REJECTED");
    if (!this.events.delete) throw new CalendarWriteError("WRITE_REJECTED");
    try {
      await this.events.delete({ calendarId: input.calendarId, eventId: input.eventId }, {
        headers: { "If-Match": input.etag }, retry: false,
      });
      return "deleted";
    } catch (error) {
      const status = statusOf(error);
      if (status === 412) return "changed";
      if (status === 404 || status === 410) return "check_absence";
      const failure = calendarRequestError(error);
      if (failure.code === "AUTH" || (status === 403 && !failure.retryable)) throw new CalendarWriteError("AUTH_REJECTED");
      if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
        throw new CalendarWriteError("WRITE_REJECTED");
      }
      throw new CalendarWriteError("WRITE_UNKNOWN");
    }
  }

  async getEvent(calendarId: string, eventId: string, confirmCalendarAccess: boolean | "write" = false): Promise<calendar_v3.Schema$Event | null> {
    if (!this.events.get) throw new CalendarError("API", "Google Calendar event lookup is unavailable.");
    try {
      const { data } = await this.events.get({ calendarId, eventId, timeZone: "UTC" });
      return data;
    } catch (error) {
      const status = statusOf(error);
      if ((status === 404 && confirmCalendarAccess) || (status === 410 && confirmCalendarAccess === "write")) {
        // Google can also return 404 when access to the calendar itself was lost.
        try {
          const { data } = await this.events.list({
            calendarId, maxResults: 1, fields: confirmCalendarAccess === "write" ? "accessRole" : "kind",
          });
          if (confirmCalendarAccess === "write" && data.accessRole !== "writer" && data.accessRole !== "owner") {
            throw new CalendarError("AUTH", "Full event access is required to verify the delete target is absent.");
          }
        } catch (accessError) {
          throw calendarRequestError(accessError);
        }
      }
      if (status === 404 || status === 410) return null;
      throw calendarRequestError(error);
    }
  }

  async listBusy(calendarId: string, range: TimeRange): Promise<TimeRange[]> {
    if (!this.freebusy) {
      throw new CalendarError("API", "Google Calendar busy lookup is unavailable.");
    }
    try {
      const { data } = await this.freebusy.query({
        requestBody: { timeMin: range.start, timeMax: range.end, items: [{ id: calendarId }] },
      });
      const calendars = data.calendars ?? {};
      const entries = Object.values(calendars);
      const calendar = Object.hasOwn(calendars, calendarId) ? calendars[calendarId]
        : calendarId === "primary" && entries.length === 1 ? entries[0] : undefined;
      if (Object.keys(data.groups ?? {}).length || !calendar || calendar.errors?.length || !Array.isArray(calendar.busy)) {
        throw new CalendarError("API", "Google Calendar did not return busy information for the configured calendar.");
      }
      return calendar.busy.map(({ start, end }) => {
        if (typeof start !== "string" || typeof end !== "string") {
          throw new CalendarError("API", "Google Calendar returned an invalid busy interval.");
        }
        try {
          validateTimeRange({ start, end });
        } catch {
          throw new CalendarError("API", "Google Calendar returned an invalid busy interval.");
        }
        return { start, end };
      });
    } catch (error) {
      throw calendarRequestError(error);
    }
  }

  async listEventsPage(calendarId: string, range: TimeRange, pageToken?: string): Promise<calendar_v3.Schema$Events> {
    try {
      const response = await this.events.list({
        calendarId,
        timeMin: range.start,
        timeMax: range.end,
        singleEvents: true,
        showDeleted: false,
        timeZone: "UTC",
        pageToken,
      });
      return response.data;
    } catch (error) {
      throw calendarRequestError(error);
    }
  }
}

function statusOf(error: unknown): number | undefined {
  return (error as { response?: { status?: number } })?.response?.status;
}

function calendarRequestError(error: unknown): CalendarError {
  if (error instanceof CalendarError) {
    return error;
  }
  // SDK errors can contain headers and token responses. Inspect only status and error code.
  const failure = error as { response?: { data?: { error?: string | { errors?: { reason?: string }[] } } } };
  const status = statusOf(error);
  const code = failure?.response?.data?.error;
  if (status === 401 || code === "invalid_grant" || code === "invalid_client" ||
      code === "unauthorized_client" || code === "invalid_token") {
    return new CalendarError("AUTH", "Google Calendar authorization failed. Check the OAuth credentials and run npm run calendar:authorize.");
  }
  const throttled = status === 403 && typeof code === "object" && code?.errors?.some(({ reason }) =>
    reason === "rateLimitExceeded" || reason === "userRateLimitExceeded");
  if ((status === 403 && !throttled) || status === 404) {
    return new CalendarError("API", "Cannot access the configured Google Calendar. Check its ID, the account's access, and whether the API is enabled.");
  }
  const retryable = status === undefined || status === 408 || status === 429 || status >= 500 || throttled === true;
  return new CalendarError("API", "Google Calendar request failed. Check the connection or try again later.", retryable);
}

export async function createGoogleCalendarClient(config: CalendarConfig): Promise<GoogleCalendarClient> {
  const auth = await loadCalendarAuth(config);
  const api = google.calendar({ version: "v3", auth, timeout: 15_000 });
  return new GoogleCalendarClient(api.events, api.freebusy, allowsEventWrites(auth.credentials.scope));
}
