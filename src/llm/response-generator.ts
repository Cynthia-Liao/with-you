import type { CreateResponse, DeleteResponse, ResponseContext } from "../query/types";
import { defaultPersonaId, type PersonaId } from "../persona/definitions";
import type { PersonaPreferenceService } from "../persona/preference-service";
import type { LlmClient } from "./client";
import { assemblePersonaPrompt } from "./persona-prompt";
import { draftQuestionText } from "./response-style";
import { deleteOutcome, eventDetails, literalTitle, readableDuration, reminderSummary, reminderTitle } from "./response-facts";
import { ResponseTime } from "./response-time";
import { inspectModelReply, responsePlan } from "./response-plan";
import { casualChatPrompt, responsePrompt, strictResponsePrompt } from "./response-prompt";

export interface ResponseAudience {
  userId?: string;
  detailedQuery?: boolean;
  now?: number;
}

type GeneratedReply = {
  content: string;
  source: "fixed" | "generated" | "fallback";
  fallbackReason?: string;
};

export class ResponseGenerator {
  constructor(
    private readonly client?: Pick<LlmClient, "generateJson">,
    private readonly model?: string,
    private readonly preferences?: Pick<PersonaPreferenceService, "getCurrentPersonaId">,
    private readonly validateContent = false,
  ) {}

  async generate(context: ResponseContext, audience?: ResponseAudience): Promise<string> {
    return (await this.generateWithDetails(context, audience)).content;
  }

  async generateWithDetails(context: ResponseContext, audience?: ResponseAudience): Promise<GeneratedReply> {
    const now = audience?.now ?? Date.now();
    const fallback = renderFallback(context, now);
    const detailed = audience?.detailedQuery ?? false;
    const plan = responsePlan(context, detailed, now);
    if (!this.client || !this.model || !plan) return { content: fallback, source: "fixed" };

    const persona = this.resolvePersona(audience?.userId);
    const validateContent = this.validateContent && context.type !== "casual_chat";
    const prompt = [validateContent ? strictResponsePrompt : responsePrompt,
      ...(context.type === "casual_chat" ? [casualChatPrompt] : []), assemblePersonaPrompt(persona)].join("\n\n");
    const schema = {
      type: "object", properties: { response: { type: "string" } },
      required: ["response"], additionalProperties: false,
    };
    const summary = !validateContent && hasOperationSummary(context);
    const guidance = { communicativeIntent: plan.communicativeIntent, allowedNextActions: plan.allowedNextActions };
    const input = validateContent ? {
      scenario: context.type, verifiedState: plan.state, ...guidance,
      references: Object.fromEntries(Object.entries(plan.facts).map(([key, { description }]) => [`{{${key}}}`, description])),
    } : {
      businessResult: {
        type: context.type, state: plan.state,
        facts: Object.fromEntries(Object.entries(plan.facts).map(([key, { value }]) => [key, value])),
      },
      context: { ...("timezone" in context && { timezone: context.timezone }),
        ...(context.type === "casual_chat" && { currentMessage: context.currentMessage }),
        ...(context.type === "query_result" && { detailedQuery: detailed }), operationSummaryIncluded: summary },
      ...guidance,
    };
    const rejected = (fallbackReason: string): GeneratedReply => ({ content: fallback, source: "fallback", fallbackReason });
    let result: unknown;
    try {
      result = await this.client.generateJson(this.model, prompt, input, schema,
        { timeoutMs: context.type === "reminder" ? 3000 : 12000, retries: 0 });
    } catch {
      return rejected("request_or_json");
    }

    if (!result || typeof result !== "object" || Object.keys(result).length !== 1 ||
        !("response" in result) || typeof result.response !== "string" || !validDiscordText(result.response)) {
      return rejected("basic_output");
    }
    const checked = validateContent ? inspectModelReply(result, plan) : { response: result.response.trim() };
    if ("reason" in checked) return rejected(checked.reason);
    const content = summary ? `${fallback}\n\n${checked.response}` : checked.response;
    return validDiscordText(content) ? { content, source: "generated" } : rejected("basic_output");
  }

  private resolvePersona(userId?: string): PersonaId {
    try {
      return (userId && this.preferences?.getCurrentPersonaId(userId)) || defaultPersonaId;
    } catch {
      console.warn("Cannot read persona preference for response generation. Using the default persona.");
      return defaultPersonaId;
    }
  }

}

function validDiscordText(text: string): boolean {
  return text.length <= 2_000 && Boolean(text.trim()) && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uD800-\uDFFF]/u.test(text);
}

function hasOperationSummary(context: ResponseContext): boolean {
  return context.type === "draft_ready" || context.type === "delete_ready" || context.type === "event_created" ||
    context.type === "delete_result" || context.type === "event_write_failed" || context.type === "switch_prompt" ||
    (context.type === "draft_notice" && context.reason === "cancelled") ||
    (context.type === "delete_notice" && context.reason === "failed");
}

function renderFallback(context: ResponseContext, now: number): string {
  const time = new ResponseTime("timezone" in context ? context.timezone : "Asia/Taipei", now);
  switch (context.type) {
    case "casual_chat":
      return "我在。剛剛沒能接上這句，你想聊的話可以再說一次。";
    case "clarification":
      return context.reason === "date" ? "你想查哪一天或哪個日期區間的行程呢？"
        : "你想查行事曆嗎？可以告訴我你想查的日期或日期區間。";
    case "unsupported":
      return "目前可以查詢指定日期的行程。你可以問「明天有什麼行程？」";
    case "error":
      if (context.source === "calendar") return "這次沒能讀取 Google Calendar，請稍後再試。";
      if (context.source === "draft") return "這次沒能處理行程資料，請稍後再試。";
      return "這次沒能解析你的訊息，可以再試一次嗎？";
    case "query_result": {
      const days = time.queryDays(context.range);
      if (!context.events.length) return `${days.label}沒有定時行程。`;
      return [days.label, ...context.events.map((event) => eventDetails(event, time, true,
        days.single && time.isOnDay(event.startTime, days.date)))].join("\n");
    }
    case "reminder": {
      const timing = context.minutesUntilStart ? `約 ${context.minutesUntilStart} 分鐘後就到` : "已到";
      return `${timing}${reminderTitle(context.title)}的開始時間（${time.point(context.startTime)}）。`;
    }
    case "event_created":
      return `已新增行程${eventDetails(context.event, time)}。${reminderSummary(context.reminders)}`;
    case "event_write_failed":
      return context.authorization
        ? "Google Calendar 拒絕新增。請確認日曆寫入權限並執行 npm run calendar:authorize 重新授權，再重啟 Bot。"
        : "Google Calendar 拒絕新增，這次沒有建立行程。";
    case "delete_empty":
    case "delete_candidates":
    case "delete_ready":
    case "delete_result":
    case "delete_notice":
      return renderDelete(context, time);
    case "switch_prompt":
      return `目前有一筆待處理的${actionName[context.from]}操作。要繼續原操作，或取消原操作並切換到新的${actionName[context.to]}請求？`;
    case "switch_executing":
      return "目前的操作正在執行或等待查證，請等這筆操作結束後再切換。";
    case "switch_result":
      return [context.switched ? "已取消原操作，接著處理新的請求。" : "已取消切換，繼續原操作。",
        renderFallback(context.response, now)].join("\n");
    case "confirmation_notice":
      return confirmationNotices[context.reason];
    case "pending_expired":
      return "這次行事曆操作已逾時。需要的話，可以重新提出需求。";
    default:
      return renderDraft(context, time, now);
  }
}

const draftNotices: Record<Extract<CreateResponse, { type: "draft_notice" }>["reason"], string> = {
  invalid_selection: "請選最新清單上的編號，或指定能容納完整行程的開始時間。",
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
  refresh_unavailable: "行程可能有變動，這次沒有刪除。目前無法讀取最新內容，Bot 重新啟動時會再查證。",
  failed: "Google Calendar 拒絕刪除，這次未刪除行程。",
  authorization: "Google Calendar 拒絕刪除。請檢查日曆寫入權限與 OAuth 授權。",
  unknown: "這筆行程的刪除結果仍待查證。Bot 會保留原目標，重新啟動時再查證。",
  already_handled: "這筆刪除操作已處理，無須再次確認。",
};

function renderDelete(response: DeleteResponse, time: ResponseTime): string {
  switch (response.type) {
    case "delete_notice":
      return deleteNotices[response.reason];
    case "delete_empty":
      return `已搜尋 ${time.range(response.range, true)}（截至時間不含），沒有符合條件的定時行程。可以提供其他日期或關鍵字嗎？`;
    case "delete_candidates":
      return ["找到多筆符合條件的行程。",
        ...response.events.map((event, index) => `${index + 1}. ${eventDetails(event, time, true)}`),
        "請回覆行程編號，或提供行程名稱與時間。"].join("\n");
    case "delete_ready":
      return [response.changed ? "行程有變動，請確認是否刪除以下行程。" : "請確認是否刪除以下行程。",
        eventDetails(response.event, time), "可以按「確認刪除」，或直接回覆「確認刪除」。"].join("\n");
    case "delete_result": {
      const outcome = deleteOutcome(response.outcome);
      return [`${outcome}。`, eventDetails(response.event, time),
        ...(response.cleanupFailed ? ["提醒清理尚未完成，後續同步會再處理。"] : [])].join("\n");
    }
  }
}

function renderDraft(response: CreateResponse, time: ResponseTime, now: number): string {
  switch (response.type) {
    case "draft_missing":
      if (response.knownStart && response.fields.length === 1 && response.fields[0] === "結束時間或時長") {
        const start = new ResponseTime(response.knownStart.timezone, now).point(response.knownStart.time);
        return `${start}開始，預計多久，或幾點結束呢？`;
      }
      return `還需要${response.fields.join("、")}，可以補充一下嗎？`;
    case "draft_clarification":
      if (response.reason === "clock_period" && response.clockChoices) {
        const formatter = new ResponseTime(response.clockChoices.timezone, now);
        const [first, second] = response.clockChoices.times.map((time) => formatter.clockLabel(time));
        return `你指的是${first}，還是${second}呢？`;
      }
      return draftQuestionText(response.reason);
    case "draft_notice":
      return draftNotices[response.reason];
    case "draft_ready":
      return [`確認要新增「${literalTitle(response.title)}」嗎？`, time.range(response.range),
        "可以按「確認新增」，或直接回覆「確認新增」。"].join("\n");
    case "draft_slots": {
      const prefix = response.conflict ? `指定時段已有衝突（${time.range(response.conflict, true)}）。` : "";
      const slots = response.slots.map((slot, index) => `${index + 1}. ${time.range(slot, true)}`);
      return [`${prefix}可容納 ${readableDuration(response.duration)}的空檔`, ...slots,
        "可以指定空檔內的開始時間，或回覆「第一個」從該空檔起點開始。"].join("\n");
    }
    case "draft_no_slots": {
      const prefix = response.conflict ? `指定時段已有衝突（${time.range(response.conflict, true)}）。\n` : "";
      const busy = response.busy.map((range) => `- ${time.range(range, true)}`);
      return [`${prefix}${time.range(response.search, true)} 內沒有可容納 ${readableDuration(response.duration)}的連續空檔。`,
        ...(busy.length ? ["該範圍的忙碌時段", ...busy] : []), "請調整日期、範圍或時長。"].join("\n");
    }
  }
}
