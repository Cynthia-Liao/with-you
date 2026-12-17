import { Temporal } from "@js-temporal/polyfill";
import type { TimeRange } from "./types";
import { parseTimestamp } from "./time";

// T05 provisional scheduling windows, in APP_TIMEZONE.
export const schedulingWindows = {
  上午: ["08:00", "12:00"],
  下午: ["12:00", "18:00"],
  conflict: ["08:00", "22:00"],
} as const;

export function localDate(instant: string, timezone: string): string {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timezone).toPlainDate().toString();
}

export function localClock(instant: string, timezone: string): string {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timezone).toPlainTime().toString();
}

export function windowFor(date: string, timezone: string, kind: keyof typeof schedulingWindows): TimeRange | undefined {
  const [from, to] = schedulingWindows[kind];
  const [start] = clockOptions(from, date, timezone);
  const [end] = clockOptions(to, date, timezone);
  return start && end ? { start, end } : undefined;
}

const clockPeriods = {
  上午: "上午", 早上: "上午", 凌晨: "上午", 清晨: "上午",
  下午: "下午", 晚上: "下午", 中午: "下午",
} as const;

export const clockPeriodAliases = Object.keys(clockPeriods);

export function normalizeClockPeriod(value: string): "上午" | "下午" | undefined {
  return Object.hasOwn(clockPeriods, value) ? clockPeriods[value as keyof typeof clockPeriods] : undefined;
}

export function clockOptions(text: string, date: string | undefined, timezone: string, period?: "上午" | "下午"): string[] {
  const value = text.normalize("NFKC").trim().replace(/\s+/g, "");
  if (Number.isFinite(parseTimestamp(value))) {
    return [new Date(Date.parse(value)).toISOString()];
  }
  if (!date) {
    return [];
  }

  const match = /^(上午|下午|早上|晚上|中午|凌晨|清晨)?(?:(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?|([\d零〇一二兩三四五六七八九十]+)[點时時](半|[\d零〇一二兩三四五六七八九十]+分?)?)$/.exec(value);
  if (!match) {
    return [];
  }
  const hour = numeral(match[2] ?? match[6]);
  const minute = match[3] ? Number(match[3]) : match[7] === "半" ? 30 : numeral(match[7]?.replace(/分$/, "") ?? "0");
  const second = Number(match[4] ?? 0);
  const millisecond = Number((match[5] ?? "").padEnd(3, "0"));
  const marker = match[1] ?? (match[6] && hour <= 12 ? period : undefined);
  const hours = marker
    ? hour < 1 || hour > 12 ? [] : [hour % 12 + (normalizeClockPeriod(marker) === "下午" ? 12 : 0)]
    : match[2] || hour === 0 || hour > 12 ? [hour] : [hour % 12, hour % 12 + 12];
  return hours.flatMap((h) => {
    try {
      const local = Temporal.PlainDate.from(date).toPlainDateTime(Temporal.PlainTime.from({
        hour: h, minute, second, millisecond,
      }, { overflow: "reject" }));
      return [local.toZonedDateTime(timezone, { disambiguation: "reject" }).toInstant().toString({ smallestUnit: "millisecond" })];
    } catch {
      return [];
    }
  });
}

export function numeral(value: string): number {
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    return Number(value);
  }
  const digit = (part: string) => "零一二三四五六七八九".indexOf(part.replace("兩", "二").replace("〇", "零"));
  if (/^[零〇一二兩三四五六七八九]$/.test(value)) {
    return digit(value);
  }
  const tens = /^([一二兩三四五六七八九]?)十([一二兩三四五六七八九]?)$/.exec(value);
  return tens ? (tens[1] ? digit(tens[1]) : 1) * 10 + (tens[2] ? digit(tens[2]) : 0) : NaN;
}

export function parseDuration(text: string): number | undefined {
  const value = text.normalize("NFKC").replace(/[\s個个又]/g, "");
  if (/^(半小時|半鐘頭)$/.test(value)) {
    return 30;
  }
  const match = /^(?:([\d.零〇一二兩三四五六七八九十]+)(半)?(?:小時|鐘頭|hr|h))?(?:(半)|([\d.零〇一二兩三四五六七八九十]+)(?:分鐘|分|min))?$/i.exec(value);
  if (!match || (!match[1] && !match[4]) || (match[3] && !match[1])) {
    return undefined;
  }
  const minutes = (match[1] ? numeral(match[1]) * 60 : 0) + (match[2] || match[3] ? 30 : 0) +
    (match[4] ? numeral(match[4]) : 0);
  return minutes > 0 && Number.isSafeInteger(minutes * 60_000) ? minutes : undefined;
}
