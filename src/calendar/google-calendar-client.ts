import { google, type calendar_v3 } from "googleapis";
import type { CalendarConfig } from "./config";
import { CalendarError } from "./errors";
import { loadCalendarAuth } from "./oauth";
import type { TimeRange } from "./types";
import { validateTimeRange } from "./time";

export class GoogleCalendarClient {
  constructor(
    private readonly events: Pick<calendar_v3.Resource$Events, "list">,
    private readonly freebusy?: Pick<calendar_v3.Resource$Freebusy, "query">,
  ) {}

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

function calendarRequestError(error: unknown): CalendarError {
  if (error instanceof CalendarError) {
    return error;
  }
  // SDK errors can contain headers and token responses. Inspect only status and error code.
  const failure = error as { response?: { status?: number; data?: { error?: string } } };
  const status = failure?.response?.status;
  const code = failure?.response?.data?.error;
  if (status === 401 || code === "invalid_grant" || code === "invalid_client" ||
      code === "unauthorized_client" || code === "invalid_token") {
    return new CalendarError("AUTH", "Google Calendar authorization failed. Check the OAuth credentials and run npm run calendar:authorize.");
  }
  if (status === 403 || status === 404) {
    return new CalendarError("API", "Cannot access the configured Google Calendar. Check its ID, the account's access, and whether the API is enabled.");
  }
  return new CalendarError("API", "Google Calendar request failed. Check the connection or try again later.");
}

export async function createGoogleCalendarClient(config: CalendarConfig): Promise<GoogleCalendarClient> {
  const auth = await loadCalendarAuth(config);
  const api = google.calendar({ version: "v3", auth, timeout: 15_000 });
  return new GoogleCalendarClient(api.events, api.freebusy);
}
