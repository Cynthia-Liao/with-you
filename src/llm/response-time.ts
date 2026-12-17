import { Temporal } from "@js-temporal/polyfill";
import type { TimeRange } from "../calendar/types";

const digits = "零一二三四五六七八九";
function chinese(value: number): string {
  if (value < 10) return digits[value];
  return (value >= 20 ? digits[Math.floor(value / 10)] : "") + "十" + (value % 10 ? digits[value % 10] : "");
}

function period(hour: number): string {
  if (hour < 6) return "凌晨";
  if (hour < 12) return "早上";
  if (hour < 13) return "中午";
  return hour < 18 ? "下午" : "晚上";
}

function ambiguous(value: Temporal.ZonedDateTime): boolean {
  const local = value.toPlainDateTime();
  return !local.toZonedDateTime(value.timeZoneId, { disambiguation: "earlier" })
    .equals(local.toZonedDateTime(value.timeZoneId, { disambiguation: "later" }));
}

export class ResponseTime {
  private readonly today: Temporal.PlainDate;

  constructor(private readonly timezone: string, now: number) {
    this.today = this.local(now).toPlainDate();
  }

  private local(time: string | number): Temporal.ZonedDateTime {
    return (typeof time === "number" ? Temporal.Instant.fromEpochMilliseconds(time) : Temporal.Instant.from(time))
      .toZonedDateTimeISO(this.timezone);
  }

  private date(value: Temporal.ZonedDateTime, explicit = false): string {
    const date = value.toPlainDate();
    const days = this.today.until(date).days;
    const relative = ["今天", "明天", "後天"][days];
    if (!explicit && relative) return relative;
    return `${explicit || value.year !== this.today.year ? `${value.year} 年 ` : ""}${value.month} 月 ${value.day} 日`;
  }

  private clock(value: Temporal.ZonedDateTime, numeric: boolean, showPeriod = true): string {
    if (numeric || value.second || value.millisecond ||
        value.microsecond || value.nanosecond) {
      const unit = value.microsecond || value.nanosecond ? "nanosecond"
        : value.millisecond ? "millisecond" : value.second ? "second" : "minute";
      return value.toPlainTime().toString({ smallestUnit: unit });
    }
    return `${showPeriod ? period(value.hour) : ""}${(value.hour % 12 === 2 ? "兩" : chinese(value.hour % 12 || 12))}點${value.minute === 30 ? "半" : value.minute
      ? `${value.minute < 10 ? "零" : ""}${chinese(value.minute)}分` : ""}`;
  }

  point(time: string): string {
    const value = this.local(time);
    const date = this.date(value);
    return `${date}${date.endsWith("日") ? " " : ""}${this.clock(value, false)}${ambiguous(value) ? `（UTC${value.offset}）` : ""}`;
  }

  clockLabel(time: string): string {
    const value = this.local(time);
    return this.clock(value, false) + (ambiguous(value) ? `（UTC${value.offset}）` : "");
  }

  range(range: TimeRange, numeric = false, dateAlreadyShown = false): string {
    const start = this.local(range.start);
    const end = this.local(range.end);
    const sameDay = start.toPlainDate().equals(end.toPlainDate());
    const crossYear = start.year !== end.year;
    const offsets = start.offset !== end.offset || ambiguous(start) || ambiguous(end);
    const firstDate = this.date(start, crossYear);
    const lastDate = this.date(end, crossYear);
    const left = this.clock(start, numeric);
    const right = this.clock(end, numeric, !sameDay || period(start.hour) !== period(end.hour) ||
      start.second !== 0 || start.millisecond !== 0 || start.microsecond !== 0 || start.nanosecond !== 0);
    const datePrefix = (label: string) => label + (numeric || label.endsWith("日") ? " " : "");
    return `${dateAlreadyShown && sameDay && !offsets ? "" : datePrefix(firstDate)}${left
    }${offsets ? `（UTC${start.offset}）` : ""}${numeric ? "–" : "到"}${sameDay ? "" : datePrefix(lastDate)
    }${right}${offsets ? `（UTC${end.offset}）` : ""}`;
  }

  queryDays(range: TimeRange): { label: string; single: boolean; date: Temporal.PlainDate } {
    const start = this.local(range.start);
    const last = this.local(range.end).subtract({ nanoseconds: 1 });
    const date = start.toPlainDate();
    const single = date.equals(last.toPlainDate());
    const explicit = start.year !== last.year;
    return { label: single ? this.date(start) : `${this.date(start, explicit)}到${this.date(last, explicit)}`, single, date };
  }

  isOnDay(time: string, day: Temporal.PlainDate): boolean {
    return this.local(time).toPlainDate().equals(day);
  }
}
