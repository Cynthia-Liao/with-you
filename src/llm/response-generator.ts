import { Temporal } from "@js-temporal/polyfill";
import type { DeleteEventSummary, TimeRange } from "../calendar/types";
import type { CreateResponse, DeleteResponse, ResponseContext } from "../query/types";
import type { ReminderSyncResult } from "../reminder/types";
import type { LlmClient, LlmRequestOptions } from "./client";
import { reminderPrompt, responsePrompt } from "./response-prompt";

const eventOpenings = ["這段期間的行程如下。", "幫你查到了，行程如下。"];
const emptyOpenings = ["這段期間沒有定時行程。", "查過了，這段期間沒有定時行程。"];
const reminderOpenings = {
  BEFORE_START: ["可以先收個尾，準備一下需要的東西。", "可以留點時間做開始前的準備。"],
  AT_START: ["準備好了就可以開始。", "可以從手邊的第一步開始。"],
};

export class ResponseGenerator {
  constructor(private readonly client?: Pick<LlmClient, "generateJson">, private readonly model?: string) {}

  async generate(context: ResponseContext): Promise<string> {
    switch (context.type) {
      case "clarification":
        return context.reason === "date"
          ? "你想查哪一天或哪個日期區間的行程呢？"
          : "你想查行事曆嗎？可以告訴我你想查的日期或日期區間。";
      case "unsupported":
        return "目前可以查詢指定日期的行程。你可以問「明天有什麼行程？」";
      case "error":
        if (context.source === "calendar") return "這次沒能讀取 Google Calendar，請稍後再試。";
        if (context.source === "draft") return "這次沒能處理行程草稿，請稍後再試。";
        return "這次沒能解析你的訊息，可以再試一次嗎？";
      case "query_result":
        return this.generateQueryResult(context);
      case "reminder":
        return this.generateReminder(context);
      case "event_created":
        return `已新增行程「${literalTitle(context.event.title)}」。\n${readableRange({ start: context.event.startTime, end: context.event.endTime }, context.timezone)}${reminderSummary(context.reminders)}`;
      case "event_write_failed":
        return context.authorization
          ? "Google Calendar 拒絕新增。請確認日曆寫入權限並執行 npm run calendar:authorize 重新授權，再重啟 Bot。"
          : "Google Calendar 拒絕新增，這次沒有建立行程。";
      case "delete_empty":
      case "delete_candidates":
      case "delete_ready":
      case "delete_result":
      case "delete_notice":
        return renderDelete(context);
      case "switch_prompt":
        return `目前有一筆待處理的${actionName[context.from]}操作。要繼續原操作，或取消原操作並切換到新的${actionName[context.to]}請求？`;
      case "switch_executing":
        return "目前的操作正在執行或等待查證，請等這筆操作結束後再切換。";
      case "switch_result":
        return [context.switched ? "已取消原操作，接著處理新的請求。" : "已取消切換，繼續原操作。",
          await this.generate(context.response)].join("\n");
      case "confirmation_notice":
        return confirmationNotices[context.reason];
      default:
        return renderDraft(context);
    }
  }

  private async generateQueryResult(context: Extract<ResponseContext, { type: "query_result" }>): Promise<string> {
    const hasEvents = context.events.length > 0;
    const opening = await this.chooseLine(responsePrompt, { result: hasEvents ? "has_events" : "empty" },
      hasEvents ? eventOpenings : emptyOpenings);

    const { range, timezone } = context;
    const first = Temporal.Instant.from(range.start).toZonedDateTimeISO(timezone).toPlainDate().toString();
    const last = Temporal.Instant.from(range.end).subtract({ milliseconds: 1 })
      .toZonedDateTimeISO(timezone).toPlainDate().toString();
    const dates = first === last ? first : `${first} 至 ${last}`;
    const lines = context.events.map((event) =>
      `- ${formatTime(event.startTime, timezone)} ～ ${formatTime(event.endTime, timezone)} ｜ ${literalTitle(event.title)}`);
    return [opening, `${dates}（${timezone}）`, ...lines].join("\n");
  }

  private async generateReminder(context: Extract<ResponseContext, { type: "reminder" }>): Promise<string> {
    const { reminderType, minutesUntilStart, title, startTime, timezone } = context;
    const line = await this.chooseLine(reminderPrompt, { reminderType, minutesUntilStart }, reminderOpenings[reminderType],
      { timeoutMs: 3_000, retries: 0 });
    const start = Temporal.Instant.from(startTime).toZonedDateTimeISO(timezone);
    const time = `${readableDate(start)} ${readableTime(start)}`;
    const characters = Array.from(title);
    const displayTitle = characters.length > 300 ? `${characters.slice(0, 300).join("")}…` : title;
    const event = `「${literalTitle(displayTitle)}」`;
    const fact = minutesUntilStart > 0
      ? `約 ${minutesUntilStart} 分鐘後就到${event}的開始時間囉（${time}）。`
      : `已到${event}預定的開始時間（${time}）。`;
    return fact + line;
  }

  private async chooseLine(prompt: string, input: object, options: string[], request?: LlmRequestOptions): Promise<string> {
    try {
      const schema = {
        type: "object",
        properties: { opening: { type: "string", enum: options } },
        required: ["opening"],
        additionalProperties: false,
      };
      const result = this.model && (request
        ? await this.client?.generateJson(this.model, prompt, input, schema, request)
        : await this.client?.generateJson(this.model, prompt, input, schema));
      if (result && typeof result === "object" && Object.keys(result).length === 1 &&
          "opening" in result && typeof result.opening === "string" && options.includes(result.opening)) {
        return result.opening;
      }
    } catch {
      // Use the default opening if Gemini is unavailable.
    }

    return options[0];
  }
}

const draftNotices: Record<Extract<CreateResponse, { type: "draft_notice" }>["reason"], string> = {
  invalid_selection: "請在最新的候選空檔內指定能容納完整時長的開始時間，或提供候選序號及其版本。",
  cancelled: "這次的行程草稿已取消。",
  blocked: "目前已有一筆進行中的操作。請先處理或取消，再提出新的要求。",
  other_channel: "目前的操作在另一個頻道開始。請回到來源頻道處理或取消。",
  stale: "草稿或候選已變更，請根據最新內容再回覆一次。",
  inactive: "目前沒有可繼續的行程草稿。你可以重新提出需求。",
  confirmation_only: "已保留待確認草稿。這一階段只準備草稿，行事曆沒有新增事件。",
};

const confirmationNotices = {
  invalid: "這次的確認已失效，請使用最新、尚未到期的草稿。",
  already_completed: "這筆行程已新增，無須再次確認。",
  unknown: "這筆行程的新增結果仍待查證。程式會保留這筆操作，避免重複建立。",
  conflict: "新增前發現新的時間衝突，而且目前無法取得候選。請提供新的時間或搜尋範圍。",
} as const;

const actionName = { create: "新增", delete: "刪除" } as const;

const deleteNotices: Record<Extract<DeleteResponse, { type: "delete_notice" }>["reason"], string> = {
  unsupported: "一次可刪除一筆有明確起訖時間的非重複行程，請指定一筆符合條件的行程。",
  invalid_selection: "請從最新的候選清單指定一個編號，或提供足以辨識一筆行程的名稱或時間。",
  ineligible: "這筆行程目前不符合可刪除的條件。請提供其他日期或關鍵字。",
  absent: "這筆候選行程已不存在。請提供其他日期或關鍵字。",
  refresh_unavailable: "Google Calendar 已拒絕依原版本刪除。目前無法取得最新內容，Bot 會在重新啟動時再查證。",
  failed: "Google Calendar 拒絕刪除，這次未刪除行程。",
  authorization: "Google Calendar 拒絕刪除。請檢查日曆寫入權限與 OAuth 授權。",
  unknown: "這筆行程的刪除結果仍待查證。Bot 會保留原目標，重新啟動時再查證。",
  already_handled: "這筆刪除操作已處理，無須再次確認。",
};

function renderDelete(response: DeleteResponse): string {
  switch (response.type) {
    case "delete_notice":
      return deleteNotices[response.reason];
    case "delete_empty":
      return `已搜尋 ${readableRange(response.range, response.timezone)}（截至時間不含），沒有符合條件的定時行程。可以提供其他日期或關鍵字嗎？`;
    case "delete_candidates":
      return [`找到多筆可刪除的行程（版本 ${response.version}）`,
        ...response.events.map((event, index) => `${index + 1}. ${eventDetails(event, response.timezone)}`),
        "請回覆要選擇的編號，例如「第二個」，或提供足以辨識該行程的名稱與時間。"].join("\n");
    case "delete_ready":
      return [response.changed ? "行程版本已變更，請重新確認目前的行程內容。" : "請確認是否刪除以下行程。",
        eventDetails(response.event, response.timezone), `可回覆「確認刪除，版本 ${response.controls.version}」。`].join("\n");
    case "delete_result": {
      const opening = response.outcome === "deleted" ? "已刪除行程。" : response.outcome === "already_absent"
        ? "查到這筆行程已不存在。" : "查證後確認這筆行程已不存在，無法判定是哪次操作刪除。";
      return [opening, eventDetails(response.event, response.timezone),
        ...(response.cleanupFailed ? ["提醒清理尚未完成，後續同步會再處理。"] : [])].join("\n");
    }
  }
}

function eventDetails(event: DeleteEventSummary, timezone: string): string {
  return `「${literalTitle(event.title)}」｜${readableRange({ start: event.startTime, end: event.endTime }, timezone)}`;
}

function renderDraft(response: CreateResponse): string {
  switch (response.type) {
    case "draft_missing":
      return `還需要${response.fields.join("、")}，可以補充一下嗎？`;
    case "draft_clarification":
      return response.question;
    case "draft_notice":
      return draftNotices[response.reason];
    case "draft_ready":
      return `行程草稿（版本 ${response.version}，待確認）\n名稱：${literalTitle(response.title)}\n時間：${readableRange(response.range, response.timezone)}`;
    case "draft_slots": {
      const prefix = response.conflict ? `指定時段已有衝突（${formatRange(response.conflict, response.timezone)}）。` : "";
      const slots = response.slots.map((slot, index) => `${index + 1}. ${formatRange(slot, response.timezone)}`);
      return [`${prefix}可容納 ${response.duration} 分鐘的空檔（版本 ${response.version}）`, ...slots,
        `可以指定空檔內的開始時間，或回覆「第 1 個，版本 ${response.version}」從該空檔起點開始。`].join("\n");
    }
    case "draft_no_slots": {
      const prefix = response.conflict ? `指定時段已有衝突（${formatRange(response.conflict, response.timezone)}）。\n` : "";
      const busy = response.busy.map((range) => `- ${formatRange(range, response.timezone)}`);
      return [`${prefix}${formatRange(response.search, response.timezone)} 內沒有可容納 ${response.duration} 分鐘的連續空檔。`,
        ...(busy.length ? ["該範圍的忙碌時段", ...busy] : []), "請調整日期、範圍或時長。"].join("\n");
    }
  }
}

function readableRange(range: TimeRange, timezone: string): string {
  const start = Temporal.Instant.from(range.start).toZonedDateTimeISO(timezone);
  const end = Temporal.Instant.from(range.end).toZonedDateTimeISO(timezone);
  const endDate = start.toPlainDate().equals(end.toPlainDate()) ? "" : `${readableDate(end)} `;
  return `${readableDate(start)} ${readableTime(start)} ～ ${endDate}${readableTime(end)}（${timezone}）`;
}

function readableDate(value: Temporal.ZonedDateTime): string {
  return `${value.year}年${value.month}月${value.day}日`;
}

function readableTime(value: Temporal.ZonedDateTime): string {
  const local = value.toPlainTime();
  return local.toString({ smallestUnit: local.millisecond ? "millisecond" : local.second ? "second" : "minute" });
}

function reminderSummary(result?: ReminderSyncResult): string {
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

function formatRange(range: TimeRange, timezone: string): string {
  return `${formatTime(range.start, timezone)} ～ ${formatTime(range.end, timezone)}`;
}

function formatTime(time: string, timezone: string): string {
  return Temporal.Instant.from(time).toZonedDateTimeISO(timezone)
    .toString({ timeZoneName: "never" }).replace("T", " ");
}

function literalTitle(title: string): string {
  return (title || "（無標題）").replace(/[\r\n]/g, " ").replace(/[\\`*_{}\[\]()~|<>]/g, "\\$&");
}
