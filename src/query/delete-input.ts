import { Temporal } from "@js-temporal/polyfill";
import { clockOptions, localDate, windowFor } from "../calendar/scheduling-policy";
import { validateTimeRange } from "../calendar/time";
import type { TimeRange } from "../calendar/types";
import type { DeleteEventPayload } from "../pending/types";
import { resolveDate, resolveDateRange } from "./date-range";
import type { DeleteCommand, MessageInput } from "./types";

export class DeleteInputError extends Error {}

export interface DeletePreparation {
  payload: DeleteEventPayload;
  question?: string;
}

export function isUnsupportedDelete(text: string): boolean {
  const normalized = text.normalize("NFKC");
  const batchList = /(?:刪除|刪掉|取消)\s*[^，,。！!？?、]+(?:、|以及|及其餘|還有)\s*[^，,。！!？?]+/.test(normalized);
  return batchList || /(?:全部|全數|一律|悉數|批次|一起刪|都刪|一併刪|每[天日週周月年]|全天|整天|所有|重[複复]|系列|\d+\s*(?:筆|個|項|场|場)|[二兩三四五六七八九十多幾]\s*(?:筆|個|項|場))/
    .test(normalized.replace(/第\s*[\d一二兩三四五六七八九十]+\s*(?:筆|個|項|場)/g, ""));
}

export function deleteCriteria(payload: DeleteEventPayload): DeleteEventPayload {
  const { searchKeyword, searchTimeRange, pendingSearchTime } = payload;
  return {
    ...(searchKeyword && { searchKeyword }),
    ...(searchTimeRange && { searchTimeRange }),
    ...(pendingSearchTime && { pendingSearchTime }),
  };
}

export function prepareDelete(
  command: DeleteCommand, message: MessageInput, timezone: string, previous: DeleteEventPayload = {},
): DeletePreparation {
  const { keyword, startTime, endTime, endDateText, dayPeriod } = command.fields;
  const searchKeyword = keyword?.trim() || previous.searchKeyword;
  const criteria = { ...deleteCriteria(previous), ...(searchKeyword && { searchKeyword }) };
  const dateText = command.dateText.trim();
  if (!dateText && !startTime && !endTime && !endDateText && !dayPeriod) {
    return { payload: criteria, ...(criteria.pendingSearchTime && { question: "delete_date_or_time" }) };
  }

  const now = message.receivedAt;
  const today = Temporal.PlainDate.from(localDate(now, timezone));
  const { searchTimeRange: oldRange, pendingSearchTime } = previous;
  const inherited = pendingSearchTime ?? {};
  const times = startTime || endTime || dayPeriod ? { startTime, endTime, dayPeriod } : inherited;
  if (times.startTime || times.endTime || times.dayPeriod || endDateText) {
    const oldDay = oldRange && localDate(oldRange.start, timezone);
    const oldEnd = oldRange && localDate(new Date(Date.parse(oldRange.end) - 1).toISOString(), timezone);
    let date: string | undefined;
    let endDate: string | undefined;
    try {
      date = dateText ? resolveDate(dateText, today)?.toString() : inherited.localDate ?? (oldDay === oldEnd ? oldDay : undefined);
      endDate = endDateText ? resolveDate(endDateText.trim(), today)?.toString() : inherited.endDate;
      if (!date || (endDateText && !endDate)) throw new DeleteInputError("delete_time_date");
      const searchTimeRange = resolveClockRange(date, timezone, times.startTime, times.endTime, times.dayPeriod, endDate);
      return { payload: { searchKeyword, searchTimeRange } };
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof DeleteInputError)) throw error;
      return { payload: { searchKeyword, pendingSearchTime: { ...times, localDate: date, endDate } },
        question: error instanceof DeleteInputError ? error.message : "delete_valid_date" };
    }
  }

  const searchTimeRange = resolveDateRange({ currentMessage: message.text, now, timezone }, dateText);
  return searchTimeRange
    ? { payload: { searchKeyword, searchTimeRange } }
    : { payload: { searchKeyword, pendingSearchTime: {} }, question: "delete_date_range" };
}

export function defaultDeleteRange(now: string, timezone: string): TimeRange {
  const today = Temporal.PlainDate.from(localDate(now, timezone));
  const boundary = (date: Temporal.PlainDate) =>
    date.toZonedDateTime(timezone).toInstant().toString({ smallestUnit: "millisecond" });
  return { start: boundary(today), end: boundary(today.add({ days: 8 })) };
}

export function resolveClockRange(date: string, timezone: string, startTime?: string, endTime?: string,
  period?: "上午" | "下午", endDate?: string): TimeRange {
  if (!startTime && !endTime && period && !endDate) {
    const window = windowFor(date, timezone, period);
    if (window) return window;
  }
  if (startTime && (!endDate || endTime)) {
    const starts = clockOptions(startTime, date, timezone, period);
    const ends = endTime ? clockOptions(endTime, endDate ?? date, timezone, period) : [];
    if (starts.length === 1 && (!endTime || (ends.length === 1 && Date.parse(ends[0]) > Date.parse(starts[0])))) {
      const range = { start: starts[0], end: ends[0] ?? new Date(Date.parse(starts[0]) + 1).toISOString() };
      validateTimeRange(range);
      return range;
    }
  }
  throw new DeleteInputError("delete_clock");
}
