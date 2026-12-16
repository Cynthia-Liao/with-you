import { Temporal } from "@js-temporal/polyfill";
import type { TimeRange } from "../calendar/types";
import type { ParserInput } from "./types";

const relativeDays: ReadonlyMap<string, number> = new Map([
  ["今天", 0], ["今日", 0], ["明天", 1], ["明日", 1], ["後天", 2], ["昨天", -1], ["昨日", -1],
]);

export function resolveDateRange(input: ParserInput, phrase: string): TimeRange | undefined {
  const index = input.currentMessage.indexOf(phrase);
  if (!phrase || index === -1) {
    return undefined;
  }
  const before = input.currentMessage.slice(0, index);
  const after = input.currentMessage.slice(index + phrase.length);
  // Reject a date extracted from the middle of a larger range or a partial-day request.
  if (/(?:\d|到|至|[~～—]|或|凌晨|早上|上午|中午|下午|傍晚|晚上)\s*$/.test(before) ||
      /^\s*(?:\d|[一二兩三四五六七八九十零〇]+(?:[點点時时])|年|月|日|號|到|至|[~～—]|或|凌晨|早上|上午|中午|下午|傍晚|晚上|早|晚|整天|以前|以後|之後|之前|起|為止)/.test(after)) {
    return undefined;
  }
  const parts = phrase.trim().split(/\s*(?:到|至|[~～—])\s*/);
  if (parts.length > 2) {
    return undefined;
  }

  try {
    const today = Temporal.Instant.from(input.now).toZonedDateTimeISO(input.timezone).toPlainDate();
    const start = resolveDate(parts[0], today);
    const last = parts.length === 2 ? resolveDate(parts[1], today) : start;
    if (!start || !last || Temporal.PlainDate.compare(start, last) > 0) {
      return undefined;
    }
    return {
      start: start.toZonedDateTime(input.timezone).toInstant().toString({ smallestUnit: "millisecond" }),
      end: last.add({ days: 1 }).toZonedDateTime(input.timezone).toInstant().toString({ smallestUnit: "millisecond" }),
    };
  } catch (error) {
    if (error instanceof RangeError) {
      return undefined;
    }
    throw error;
  }
}

export function resolveDate(phrase: string, today: Temporal.PlainDate): Temporal.PlainDate | undefined {
  const days = relativeDays.get(phrase);
  if (days !== undefined) {
    return today.add({ days });
  }
  const weekday = /^([上這本下])(?:週|周|星期)([一二三四五六日天])$/.exec(phrase);
  if (weekday) {
    const weekOffset = weekday[1] === "上" ? -1 : weekday[1] === "下" ? 1 : 0;
    const dayOfWeek = "一二三四五六日".indexOf(weekday[2].replace("天", "日")) + 1;
    return today.add({ days: weekOffset * 7 + dayOfWeek - today.dayOfWeek });
  }
  const absolute = /^(\d{4})-(\d{2})-(\d{2})$/.exec(phrase) ??
    /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(phrase) ??
    /^(\d{4})年(\d{1,2})月(\d{1,2})[日號]$/.exec(phrase);
  if (absolute) {
    return Temporal.PlainDate.from({
      year: Number(absolute[1]), month: Number(absolute[2]), day: Number(absolute[3]),
    }, { overflow: "reject" });
  }
  return undefined;
}
