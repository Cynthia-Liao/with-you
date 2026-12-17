import { CalendarService } from "./calendar-service";
import { readCalendarConfig } from "./config";
import { CalendarError } from "./errors";
import { createGoogleCalendarClient } from "./google-calendar-client";
import { authorizeCalendar } from "./oauth";

async function main(args: string[]): Promise<void> {
  try {
    const [command, start, end] = args;
    if (command === "authorize" && args.length === 1) {
      await authorizeCalendar(readCalendarConfig());
      console.log("Google Calendar authorization saved.");
      return;
    }
    if (command === "list" && args.length === 3) {
      const config = readCalendarConfig();
      const client = await createGoogleCalendarClient(config);
      const service = new CalendarService(client, config.calendarId);
      console.log(JSON.stringify(await service.listEvents({ start, end }), null, 2));
      return;
    }
    throw new CalendarError("CONFIG", "Usage: npm run calendar:authorize or npm run calendar:list -- <start> <end>");
  } catch (error) {
    console.error(error instanceof CalendarError ? `[${error.code}] ${error.message}` : "Calendar command failed.");
    process.exitCode = 1;
  }
}

void main(process.argv.slice(2));
