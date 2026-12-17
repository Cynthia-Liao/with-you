import type { CalendarEvent } from "../calendar/types";
import type { ResponseContext } from "../query/types";
import type { ReminderSyncResult } from "../reminder/types";
import type { ResponseTime } from "./response-time";

export function reminderSummary(result?: ReminderSyncResult): string {
  if (!result) return "";
  const scheduled = result.records.filter((record) => record.status === "SCHEDULED")
    .map((record) => record.reminderType === "BEFORE_START" ? "開始前十分鐘" : "開始當下");
  const lines = [];
  if (scheduled.length) lines.push(`已安排${scheduled.join("及")}的提醒。`);
  if (result.outcome === "PARTIAL") lines.push("提醒尚未完整建立。");
  if (result.records.length && result.records.every((record) => record.status === "SKIPPED_PAST")) {
    lines.push("這筆行程的提醒時間已過。");
  }
  return lines.length ? "\n" + lines.join("\n") : "";
}

export function readableDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const remainder = Number((minutes % 60).toFixed(5));
  return [hours ? `${hours} 小時` : "", remainder ? `${remainder} 分鐘` : ""].filter(Boolean).join(" ");
}

export function literalTitle(title: string): string {
  return (title || "（無標題）").replace(/[\r\n]/g, " ").replace(/[\\`*_{}\[\]()~|<>]/g, "\\$&");
}


export function eventDetails(event: Pick<CalendarEvent, "title" | "startTime" | "endTime">, time: ResponseTime,
  numeric = false, dateAlreadyShown = false): string {
  const range = time.range({ start: event.startTime, end: event.endTime }, numeric, dateAlreadyShown);
  const title = `「${literalTitle(event.title)}」`;
  return numeric ? `${range}　${title}` : `${title}${range}`;
}

export function reminderTitle(title: string): string {
  const characters = Array.from(title);
  return `「${literalTitle(characters.length > 300 ? characters.slice(0, 300).join("") + "…" : title)}」`;
}

export function deleteOutcome(outcome: Extract<ResponseContext, { type: "delete_result" }>["outcome"]): string {
  return outcome === "deleted" ? "已刪除行程" : outcome === "already_absent"
    ? "查到這筆行程已不存在" : "查證後這筆行程已不存在，無法判定是哪次操作刪除";
}
