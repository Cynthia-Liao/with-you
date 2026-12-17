import { resolve } from "node:path";
import { CalendarError } from "./errors";

export interface CalendarConfig {
  calendarId: string;
  credentialsPath: string;
  tokenPath: string;
}

export function readCalendarConfig(env: NodeJS.ProcessEnv = process.env): CalendarConfig {
  const calendarId = required(env, "GOOGLE_CALENDAR_ID");
  const credentialsPath = resolve(required(env, "GOOGLE_CALENDAR_CREDENTIALS_PATH"));
  const tokenPath = resolve(required(env, "GOOGLE_CALENDAR_TOKEN_PATH"));
  if (credentialsPath === tokenPath) {
    throw new CalendarError("CONFIG", "Google credentials and token must use different files.");
  }
  return { calendarId, credentialsPath, tokenPath };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new CalendarError("CONFIG", `Set ${name} before using Google Calendar.`);
  }
  return value;
}
