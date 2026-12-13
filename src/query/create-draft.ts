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
      throw new DraftInputError("請提供整體移動的方向與時長，或直接提供新的起訖時間。");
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
      throw new DraftInputError("請直接提供完整的新時間，或只回答要保留哪一項。");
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

  const addsClockPeriod = !!fields.dayPeriod && !fields.startTime && !fields.endTime &&
    !!(previous.timeHints?.startTime || previous.timeHints?.endTime) && !fields.preferredStart && !fields.preferredEnd;
  const windowChanged = !!(fields.preferredStart || fields.preferredEnd || (fields.dayPeriod && !addsClockPeriod));
  if (windowChanged && (fields.preferredStart || fields.preferredEnd)) {
    // A one-sided preference can reuse the existing opposite boundary.
    if (!hints.preferredStart && payload.preferredTimeRange) {
      hints.preferredStart = localClock(payload.preferredTimeRange.start, timezone);
    }
    if (!hints.preferredEnd && payload.preferredTimeRange) {
      hints.preferredEnd = localClock(payload.preferredTimeRange.end, timezone);
    }
  }
  if (hints.preferredStart || hints.preferredEnd || (hints.dayPeriod && !addsClockPeriod)) {
    const preference = readPreference(hints, date, timezone);
    if (!preference) {
      storeHints(payload, hints);
      if (suppliedDuration !== undefined && !(payload.startTime && payload.endTime)) payload.durationMinutes = suppliedDuration;
      return { payload, question: "想在哪段時間內找空檔？請提供明確的開始和結束時間，例如 13:00 到 17:00。" };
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
      return { payload, question: "請用上午、下午或 24 小時制確認時間，例如下午四點或 16:00。" };
    }
    if (payload.startTime && payload.endTime && (start === undefined || end === undefined) && explicitDuration === undefined) {
      payload.pendingClarification = { kind: start ? "start_change" : "end_change", time: start ?? end! };
      delete payload.timeHints;
      return { payload, question: start
        ? "新的開始時間已記下。要維持原時長，還是維持原結束時間？"
        : "新的結束時間已記下。要維持原時長，還是維持原開始時間？" };
    }
    assignTimes(payload, start ?? (end && explicitDuration === undefined ? payload.startTime : undefined),
      end ?? (start && explicitDuration === undefined ? payload.endTime : undefined),
      explicitDuration ?? (start && end ? undefined : payload.durationMinutes), timezone);
    clearResolvedHints(payload);
    return { payload };
  }

  if (suppliedDuration !== undefined && payload.startTime && payload.endTime && suppliedDuration !== payload.durationMinutes) {
    payload.pendingClarification = { kind: "duration_change", minutes: suppliedDuration };
    return { payload, question: "改成新的時長時，要維持原開始時間，還是維持原結束時間？" };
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
        throw new DraftInputError("起訖時間和提供的時長不一致，請確認要使用哪一組資料。");
      }
      const date = localDate(start, timezone);
      if (localDate(end, timezone) !== date || (payload.localDate && payload.localDate !== date)) {
        throw new DraftInputError("目前支援同一天內的行程，請提供同日的起訖時間。");
      }
      payload.localDate = date;
      minutes = actual;
    }
  } catch (error) {
    if (error instanceof DraftInputError) throw error;
    throw new DraftInputError("請確認結束時間晚於開始時間，並提供有效的時長。");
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
    throw new DraftInputError("請提供一個明確日期，例如明天、下週一或 2026-12-15。");
  }
  const absolute = [fields.startTime, fields.endTime, fields.preferredStart, fields.preferredEnd]
    .find((value) => value && Number.isFinite(parseTimestamp(value.trim())));
  return absolute ? localDate(absolute.trim(), timezone) : previous.localDate ??
    (previous.startTime ? localDate(previous.startTime, timezone) : undefined);
}

function retime(payload: CreateEventPayload, date: string, timezone: string): void {
  function move(time: string): string {
    const [result] = clockOptions(localClock(time, timezone), date, timezone);
    if (!result) throw new DraftInputError("這一天的當地時間無法確定，請提供另一個時刻。");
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
  throw new DraftInputError("請說明要保留哪一項，或直接提供新的起訖時間。");
}

function readDuration(text: string): number {
  const minutes = parseDuration(text);
  if (minutes === undefined) throw new DraftInputError("請提供有效的活動時長，例如 90 分鐘或兩小時。");
  return minutes;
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
