import { Temporal } from "@js-temporal/polyfill";
import { clockOptions, localClock, localDate, parseDuration, windowFor } from "../calendar/scheduling-policy";
import { addMinutes, contains, durationMinutes, eventEnd, eventStart, parseTimestamp, validateTimeRange } from "../calendar/time";
import type { TimeRange } from "../calendar/types";
import type { CreateEventPayload, CreateTimeHints } from "../pending/types";
import type { DraftFields } from "./create-input";
import { resolveDate } from "./date-range";

export class DraftInputError extends Error {}

export function editDraft(
  previous: CreateEventPayload, fields: DraftFields, dateText: string, now: string, timezone: string,
): { payload: CreateEventPayload; question?: string } {
  const payload = { ...previous };
  if (fields.title) {
    payload.title = fields.title.trim();
  }
  const date = resolveDraftDate(previous, fields, dateText, now, timezone);
  if (date) {
    payload.localDate = date;
  }
  const suppliedDuration = fields.durationText ? readDuration(fields.durationText) : undefined;
  const clarification = previous.pendingClarification;
  if (fields.shiftText || fields.shiftDirection) {
    if (!fields.shiftText || !fields.shiftDirection || !previous.startTime || !previous.endTime ||
        dateText || fields.startTime || fields.endTime || suppliedDuration !== undefined ||
        fields.preferredStart || fields.preferredEnd || fields.dayPeriod) {
      throw new DraftInputError("shift_details");
    }
    const minutes = readDuration(fields.shiftText) * (fields.shiftDirection === "later" ? 1 : -1);
    const start = addMinutes(previous.startTime, minutes);
    const end = addMinutes(previous.endTime, minutes);
    payload.localDate = localDate(start, timezone);
    if (payload.localDate !== date) {
      delete payload.preferredTimeRange;
      delete payload.conflictSearchRange;
    }
    assignTimes(payload, start, end, undefined, timezone);
    clearResolvedHints(payload);
    return { payload };
  }

  if (fields.resolution) {
    if (dateText || suppliedDuration !== undefined || fields.startTime || fields.endTime ||
        fields.preferredStart || fields.preferredEnd || fields.dayPeriod) {
      throw new DraftInputError("resolution_or_new_range");
    }
    applyResolution(payload, fields.resolution, timezone);
    clearResolvedHints(payload);
    return { payload };
  }

  const hints: CreateTimeHints = { ...previous.timeHints };
  for (const key of ["startTime", "endTime", "preferredStart", "preferredEnd", "dayPeriod"] as const) {
    if (key === "dayPeriod") {
      if (fields.dayPeriod) hints.dayPeriod = fields.dayPeriod;
    } else if (fields[key]) {
      hints[key] = fields[key];
    }
  }
  if (date && date !== previous.localDate && previous.localDate) {
    delete payload.conflictSearchRange;
    retime(payload, date, timezone);
  }
  if (!date) {
    if (suppliedDuration !== undefined) payload.durationMinutes = suppliedDuration;
    storeHints(payload, hints);
    return { payload };
  }

  const hasClockHint = !!(hints.startTime || hints.endTime);
  const windowChanged = !!(fields.preferredStart || fields.preferredEnd || (fields.dayPeriod && !hasClockHint));
  if (windowChanged && (fields.preferredStart || fields.preferredEnd)) {
    // A one-sided preference can reuse the existing opposite boundary.
    if (!hints.preferredStart && payload.preferredTimeRange) {
      hints.preferredStart = localClock(payload.preferredTimeRange.start, timezone);
    }
    if (!hints.preferredEnd && payload.preferredTimeRange) {
      hints.preferredEnd = localClock(payload.preferredTimeRange.end, timezone);
    }
  }
  if (hints.preferredStart || hints.preferredEnd || (hints.dayPeriod && !hasClockHint)) {
    const preference = readPreference(hints, date, timezone);
    if (!preference) {
      storeHints(payload, hints);
      if (suppliedDuration !== undefined && !(payload.startTime && payload.endTime)) payload.durationMinutes = suppliedDuration;
      return { payload, question: "preference_bounds" };
    }
    payload.preferredTimeRange = preference;
    delete payload.conflictSearchRange;
    delete hints.preferredStart;
    delete hints.preferredEnd;
    if (!hints.startTime && !hints.endTime) {
      delete payload.startTime;
      delete payload.endTime;
    }
  }

  const proposedDuration = clarification?.kind === "duration_change" && typeof clarification.minutes === "number"
    ? clarification.minutes : undefined;
  if (clarification?.kind === "start_change" && typeof clarification.time === "string" &&
      !hints.startTime && (suppliedDuration !== undefined || hints.endTime)) {
    hints.startTime = clarification.time;
  }
  if (clarification?.kind === "end_change" && typeof clarification.time === "string" &&
      !hints.endTime && (suppliedDuration !== undefined || hints.startTime)) {
    hints.endTime = clarification.time;
  }
  const replacesTime = !!(hints.startTime || hints.endTime);
  const explicitDuration = suppliedDuration ?? (replacesTime ? proposedDuration : undefined);
  if (replacesTime) {
    const start = readClock(hints.startTime, date, timezone, hints.dayPeriod, payload.startTime, payload.preferredTimeRange);
    const end = readClock(hints.endTime, date, timezone, hints.dayPeriod, payload.endTime ?? start, payload.preferredTimeRange);
    if ((hints.startTime && !start) || (hints.endTime && !end)) {
      if (explicitDuration !== undefined && !(payload.startTime && payload.endTime)) payload.durationMinutes = explicitDuration;
      storeHints(payload, hints);
      return { payload, question: "clock_period" };
    }
    if (payload.startTime && payload.endTime && (start === undefined || end === undefined) && explicitDuration === undefined) {
      payload.pendingClarification = { kind: start ? "start_change" : "end_change", time: start ?? end! };
      delete payload.timeHints;
      return { payload, question: start
        ? "changed_start"
        : "changed_end" };
    }
    assignTimes(payload, start ?? (end && explicitDuration === undefined ? payload.startTime : undefined),
      end ?? (start && explicitDuration === undefined ? payload.endTime : undefined),
      explicitDuration ?? (start && end ? undefined : payload.durationMinutes), timezone);
    clearResolvedHints(payload);
    return { payload };
  }

  if (suppliedDuration !== undefined && payload.startTime && payload.endTime && suppliedDuration !== payload.durationMinutes) {
    payload.pendingClarification = { kind: "duration_change", minutes: suppliedDuration };
    return { payload, question: "changed_duration" };
  }
  if (suppliedDuration !== undefined) {
    assignTimes(payload, payload.startTime, payload.endTime, suppliedDuration, timezone);
  }
  if (windowChanged || (dateText && date !== previous.localDate)) {
    delete payload.pendingClarification;
  }
  delete payload.timeHints;
  return { payload };
}

export function assignTimes(
  payload: CreateEventPayload, start: string | undefined, end: string | undefined, minutes: number | undefined, timezone: string,
): void {
  try {
    start ??= end && minutes !== undefined ? eventStart(end, minutes) : undefined;
    end ??= start && minutes !== undefined ? eventEnd(start, minutes) : undefined;
    if (start && end) {
      const actual = durationMinutes({ start, end });
      if (minutes !== undefined && actual !== minutes) {
        throw new DraftInputError("duration_mismatch");
      }
      const date = localDate(start, timezone);
      if (localDate(end, timezone) !== date || (payload.localDate && payload.localDate !== date)) {
        throw new DraftInputError("same_day");
      }
      payload.localDate = date;
      minutes = actual;
    }
  } catch (error) {
    if (error instanceof DraftInputError) throw error;
    throw new DraftInputError("end_after_start");
  }
  if (start) payload.startTime = start; else delete payload.startTime;
  if (end) payload.endTime = end; else delete payload.endTime;
  if (minutes !== undefined) payload.durationMinutes = minutes; else delete payload.durationMinutes;
}

function resolveDraftDate(previous: CreateEventPayload, fields: DraftFields, dateText: string, now: string, timezone: string) {
  if (dateText) {
    try {
      const today = Temporal.PlainDate.from(localDate(now, timezone));
      const date = resolveDate(dateText.trim(), today);
      if (date) return date.toString();
    } catch {
      // Invalid absolute dates are reported as a clarification.
    }
    throw new DraftInputError("invalid_date");
  }
  const absolute = [fields.startTime, fields.endTime, fields.preferredStart, fields.preferredEnd]
    .find((value) => value && Number.isFinite(parseTimestamp(value.trim())));
  return absolute ? localDate(absolute.trim(), timezone) : previous.localDate ??
    (previous.startTime ? localDate(previous.startTime, timezone) : undefined);
}

function retime(payload: CreateEventPayload, date: string, timezone: string): void {
  function move(time: string): string {
    const [result] = clockOptions(localClock(time, timezone), date, timezone);
    if (!result) throw new DraftInputError("invalid_local_time");
    return result;
  }
  if (payload.startTime) payload.startTime = move(payload.startTime);
  if (payload.endTime) payload.endTime = move(payload.endTime);
  if (payload.startTime && payload.endTime) {
    assignTimes(payload, payload.startTime, payload.endTime, undefined, timezone);
  }
  if (payload.preferredTimeRange) {
    payload.preferredTimeRange = { start: move(payload.preferredTimeRange.start), end: move(payload.preferredTimeRange.end) };
  }
}

function applyResolution(payload: CreateEventPayload, resolution: NonNullable<DraftFields["resolution"]>, timezone: string): void {
  const proposed = payload.pendingClarification;
  if (proposed?.kind === "start_change" && typeof proposed.time === "string") {
    if (resolution === "keep_end") {
      assignTimes(payload, proposed.time, payload.endTime, undefined, timezone);
      return;
    }
    if (resolution === "keep_duration") {
      assignTimes(payload, proposed.time, undefined, payload.durationMinutes, timezone);
      return;
    }
  }
  if (proposed?.kind === "end_change" && typeof proposed.time === "string") {
    if (resolution === "keep_start") {
      assignTimes(payload, payload.startTime, proposed.time, undefined, timezone);
      return;
    }
    if (resolution === "keep_duration") {
      assignTimes(payload, undefined, proposed.time, payload.durationMinutes, timezone);
      return;
    }
  }
  if (proposed?.kind === "duration_change" && typeof proposed.minutes === "number") {
    if (resolution === "keep_start") {
      assignTimes(payload, payload.startTime, undefined, proposed.minutes, timezone);
      return;
    }
    if (resolution === "keep_end") {
      assignTimes(payload, undefined, payload.endTime, proposed.minutes, timezone);
      return;
    }
  }
  throw new DraftInputError("invalid_resolution");
}

function readDuration(text: string): number {
  const minutes = parseDuration(text);
  if (minutes === undefined) throw new DraftInputError("invalid_duration");
  return minutes;
}

export function pendingClockPeriod(payload: CreateEventPayload, timezone: string) {
  const { localDate: date, timeHints, preferredTimeRange } = payload;
  if (!date || !timeHints) return undefined;
  const start = readClock(timeHints.startTime, date, timezone, timeHints.dayPeriod, payload.startTime, preferredTimeRange);
  for (const field of ["startTime", "endTime"] as const) {
    const text = timeHints[field];
    const previous = field === "startTime" ? payload.startTime : payload.endTime ?? start;
    if (!text || readClock(text, date, timezone, timeHints.dayPeriod, previous, preferredTimeRange)) continue;
    const [first, second] = clockOptions(text, date, timezone, timeHints.dayPeriod);
    if (first && second) return { field, text, times: [first, second] as const };
  }
  return undefined;
}

function readClock(text: string | undefined, date: string, timezone: string, period?: "上午" | "下午",
  previous?: string, window?: TimeRange): string | undefined {
  if (!text) return undefined;
  const options = clockOptions(text, date, timezone, period);
  if (options.length <= 1) return options[0];
  const inWindow = window && options.filter((candidate) => {
    const { start, end } = validateTimeRange(window);
    return Date.parse(candidate) >= start && Date.parse(candidate) <= end;
  });
  if (inWindow && inWindow.length === 1) return inWindow[0];
  if (previous) {
    const afterNoon = (time: string) => Number(localClock(time, timezone).slice(0, 2)) >= 12;
    return options.find((time) => afterNoon(time) === afterNoon(previous));
  }
  return undefined;
}

function readPreference(hints: CreateTimeHints, date: string, timezone: string): TimeRange | undefined {
  if (!hints.preferredStart && !hints.preferredEnd) {
    return hints.dayPeriod && windowFor(date, timezone, hints.dayPeriod);
  }
  const start = readClock(hints.preferredStart, date, timezone, hints.dayPeriod);
  const end = readClock(hints.preferredEnd, date, timezone, hints.dayPeriod, start);
  if (!start || !end || Date.parse(start) >= Date.parse(end)) return undefined;
  const range = { start, end };
  const dateBounds = Temporal.PlainDate.from(date);
  const day = {
    start: dateBounds.toZonedDateTime(timezone).toInstant().toString(),
    end: dateBounds.add({ days: 1 }).toZonedDateTime(timezone).toInstant().toString(),
  };
  return contains(day, range) ? range : undefined;
}

function storeHints(payload: CreateEventPayload, hints: CreateTimeHints): void {
  if (Object.keys(hints).length) payload.timeHints = hints;
  else delete payload.timeHints;
}

function clearResolvedHints(payload: CreateEventPayload): void {
  delete payload.pendingClarification;
  delete payload.timeHints;
}
