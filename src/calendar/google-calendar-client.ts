import { google, type calendar_v3 } from "googleapis";
import type { CalendarConfig } from "./config";
import { CalendarError } from "./errors";
import { loadCalendarAuth } from "./oauth";
import type { TimeRange } from "./types";

export class GoogleCalendarClient {
  constructor(private readonly events: Pick<calendar_v3.Resource$Events, "list">) {}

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
      if (error instanceof CalendarError) {
        throw error;
      }
      // SDK errors can contain headers and token responses. Inspect only status and error code.
      const failure = error as { response?: { status?: number; data?: { error?: string } } };
      const status = failure?.response?.status;
      const code = failure?.response?.data?.error;
      if (status === 401 || code === "invalid_grant" || code === "invalid_client" ||
          code === "unauthorized_client" || code === "invalid_token") {
        throw new CalendarError("AUTH", "Google Calendar authorization failed. Check the OAuth credentials and run npm run calendar:authorize.");
      }
      if (status === 403 || status === 404) {
        throw new CalendarError("API", "Cannot access the configured Google Calendar. Check its ID, the account's access, and whether the API is enabled.");
      }
      throw new CalendarError("API", "Google Calendar request failed. Check the connection or try again later.");
    }
  }
}

export async function createGoogleCalendarClient(config: CalendarConfig): Promise<GoogleCalendarClient> {
  const auth = await loadCalendarAuth(config);
  return new GoogleCalendarClient(google.calendar({ version: "v3", auth, timeout: 15_000 }).events);
}
