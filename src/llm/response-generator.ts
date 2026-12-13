import { Temporal } from "@js-temporal/polyfill";
import type { TimeRange } from "../calendar/types";
import type { CreateResponse, ResponseContext } from "../query/types";
import type { LlmClient } from "./client";
import { responsePrompt } from "./response-prompt";

const eventOpenings = ["這段期間的行程如下。", "幫你查到了，行程如下。"];
const emptyOpenings = ["這段期間沒有定時行程。", "查過了，這段期間沒有定時行程。"];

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
      case "event_created":
        return `已新增行程「${literalTitle(context.event.title)}」。\n${readableRange({ start: context.event.startTime, end: context.event.endTime }, context.timezone)}`;
      case "event_write_failed":
        return context.authorization
          ? "Google Calendar 拒絕新增。請確認日曆寫入權限並執行 npm run calendar:authorize 重新授權，再重啟 Bot。"
          : "Google Calendar 拒絕新增，這次沒有建立行程。";
      case "confirmation_notice":
        return confirmationNotices[context.reason];
      default:
        return renderDraft(context);
    }
  }

  private async generateQueryResult(context: Extract<ResponseContext, { type: "query_result" }>): Promise<string> {
    const hasEvents = context.events.length > 0;
    const options = hasEvents ? eventOpenings : emptyOpenings;
    let opening = options[0];
    try {
      const result = this.model && await this.client?.generateJson(this.model, responsePrompt, {
        result: hasEvents ? "has_events" : "empty",
      }, {
        type: "object",
        properties: { opening: { type: "string", enum: options } },
        required: ["opening"],
        additionalProperties: false,
      });
      if (result && typeof result === "object" && Object.keys(result).length === 1 &&
          "opening" in result && typeof result.opening === "string" && options.includes(result.opening)) {
        opening = result.opening;
      }
    } catch {
      // Use the default opening if Gemini is unavailable.
    }

    const { range, timezone } = context;
    const first = Temporal.Instant.from(range.start).toZonedDateTimeISO(timezone).toPlainDate().toString();
    const last = Temporal.Instant.from(range.end).subtract({ milliseconds: 1 })
      .toZonedDateTimeISO(timezone).toPlainDate().toString();
    const dates = first === last ? first : `${first} 至 ${last}`;
    const lines = context.events.map((event) =>
      `- ${formatTime(event.startTime, timezone)} ～ ${formatTime(event.endTime, timezone)} ｜ ${literalTitle(event.title)}`);
    return [opening, `${dates}（${timezone}）`, ...lines].join("\n");
  }
}

const draftNotices: Record<Extract<CreateResponse, { type: "draft_notice" }>["reason"], string> = {
  invalid_selection: "請在最新的候選空檔內指定能容納完整時長的開始時間，或提供候選序號及其版本。",
  cancelled: "這次的行程草稿已取消。",
  blocked: "目前已有一筆進行中的操作。請先處理或取消，再提出新的要求。",
  other_channel: "目前的操作在另一個頻道開始。請回到來源頻道處理或取消。",
  stale: "草稿或候選已變更，請根據最新內容再回覆一次。",
  inactive: "目前沒有可繼續的行程草稿。你可以重新提出新增需求。",
  confirmation_only: "已保留待確認草稿。這一階段只準備草稿，行事曆沒有新增事件。",
};

const confirmationNotices = {
  invalid: "這次的確認已失效，請使用最新、尚未到期的草稿。",
  already_completed: "這筆行程已新增，無須再次確認。",
  unknown: "這筆行程的新增結果仍待查證。程式會保留這筆操作，避免重複建立。",
  conflict: "新增前發現新的時間衝突，而且目前無法取得候選。請提供新的時間或搜尋範圍。",
} as const;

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
  const time = (value: typeof start) => {
    const local = value.toPlainTime();
    return local.toString({ smallestUnit: local.millisecond ? "millisecond" : local.second ? "second" : "minute" });
  };
  const date = (value: typeof start) => `${value.year}年${value.month}月${value.day}日`;
  const endDate = start.toPlainDate().equals(end.toPlainDate()) ? "" : `${date(end)} `;
  return `${date(start)} ${time(start)} ～ ${endDate}${time(end)}（${timezone}）`;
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
