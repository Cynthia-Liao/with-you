import { Temporal } from "@js-temporal/polyfill";
import type { TimeRange } from "../calendar/types";

export const executionGraceMs = 60_000;
export const syncRetryDelayMs = 30_000;

export function readReminderSyncPolicy(env: NodeJS.ProcessEnv, timezone: string) {
  const time = env.REMINDER_SYNC_TIME?.trim() || "04:00";
  const days = env.REMINDER_SYNC_DAYS?.trim() || "7";
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error("REMINDER_SYNC_TIME must be HH:mm.");
  }
  if (!/^\d+$/.test(days) || !Number.isSafeInteger(Number(days)) || Number(days) < 1) {
    throw new Error("REMINDER_SYNC_DAYS must be a positive integer.");
  }
  const localTime = Temporal.PlainTime.from(time);
  const lookaheadDays = Number(days);
  // Validate the configured horizon before starting the Bot.
  Temporal.Now.zonedDateTimeISO(timezone).add({ days: lookaheadDays });
  return { timezone, localTime, lookaheadDays };
}

type ReminderSyncPolicy = ReturnType<typeof readReminderSyncPolicy>;

export function syncRangeAt(now: number, policy: ReminderSyncPolicy): TimeRange {
  const start = Temporal.Instant.fromEpochMilliseconds(now);
  const end = start.toZonedDateTimeISO(policy.timezone).add({ days: policy.lookaheadDays }).toInstant();
  return { start: start.toString(), end: end.toString() };
}

export function nextDailySync(now: number, policy: ReminderSyncPolicy): number {
  const date = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(policy.timezone).toPlainDate();
  const at = (day: Temporal.PlainDate) =>
    day.toZonedDateTime({ timeZone: policy.timezone, plainTime: policy.localTime }).epochMilliseconds;
  const today = at(date);
  return today > now ? today : at(date.add({ days: 1 }));
}
