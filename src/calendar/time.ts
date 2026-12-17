import { CalendarError } from "./errors";
import type { TimeRange } from "./types";

export function validateTimeRange(range: TimeRange): { start: number; end: number } {
  const start = parseTimestamp(range.start);
  const end = parseTimestamp(range.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    throw new CalendarError("RANGE", "Specify valid start and end timestamps with a UTC offset. Start must precede end.");
  }
  return { start, end };
}

export function durationMilliseconds(minutes: number): number {
  const milliseconds = minutes * 60_000;
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw new CalendarError("RANGE", "Invalid event duration.");
  }
  return milliseconds;
}

export function addMinutes(timestamp: string, minutes: number): string {
  const milliseconds = parseTimestamp(timestamp) + minutes * 60_000;
  if (!Number.isSafeInteger(milliseconds) || Math.abs(milliseconds) > 8.64e15) {
    throw new CalendarError("RANGE", "Invalid event timestamp.");
  }
  return new Date(milliseconds).toISOString();
}

export function eventEnd(start: string, minutes: number): string {
  durationMilliseconds(minutes);
  return addMinutes(start, minutes);
}

export function eventStart(end: string, minutes: number): string {
  durationMilliseconds(minutes);
  return addMinutes(end, -minutes);
}

export function durationMinutes(range: TimeRange): number {
  const { start, end } = validateTimeRange(range);
  return (end - start) / 60_000;
}

export function overlaps(a: TimeRange, b: TimeRange): boolean {
  const left = validateTimeRange(a);
  const right = validateTimeRange(b);
  return left.start < right.end && right.start < left.end;
}

export function contains(outer: TimeRange, inner: TimeRange): boolean {
  const bounds = validateTimeRange(outer);
  const interval = validateTimeRange(inner);
  return bounds.start <= interval.start && interval.end <= bounds.end;
}

export function mergeBusy(intervals: TimeRange[], range: TimeRange): TimeRange[] {
  const bounds = validateTimeRange(range);
  const ordered = intervals.map(validateTimeRange)
    .map(({ start, end }) => ({ start: Math.max(start, bounds.start), end: Math.min(end, bounds.end) }))
    .filter(({ start, end }) => start < end)
    .sort((a, b) => a.start - b.start);
  const merged: typeof ordered = [];
  for (const interval of ordered) {
    const last = merged.at(-1);
    if (last && last.end >= interval.start) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push(interval);
    }
  }
  return merged.map(({ start, end }) => isoRange(start, end));
}

export function subtractBusy(range: TimeRange, intervals: TimeRange[]): TimeRange[] {
  const { start, end } = validateTimeRange(range);
  const slots: TimeRange[] = [];
  let cursor = start;
  for (const interval of mergeBusy(intervals, range)) {
    const busy = validateTimeRange(interval);
    if (cursor < busy.start) {
      slots.push(isoRange(cursor, busy.start));
    }
    cursor = busy.end;
  }
  if (cursor < end) {
    slots.push(isoRange(cursor, end));
  }
  return slots;
}

function isoRange(start: number, end: number): TimeRange {
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

export function parseTimestamp(value: string | null | undefined): number {
  // Check the wall-clock portion as well as the offset. Date.parse alone rolls some invalid dates forward.
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value ?? "");
  if (!match || !value) {
    return NaN;
  }
  const local = new Date(`${match[1]}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== match[1]) {
    return NaN;
  }
  return Date.parse(value);
}
