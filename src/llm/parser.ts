import { clockOptions, normalizeClockPeriod, parseDuration } from "../calendar/scheduling-policy";
import { draftDateText, resolveDateRange, resolveDraftDatePhrase } from "../query/date-range";
import { deleteIntents, switchIntents, type DeleteCommand, type ParserInput, type ParserOutput } from "../query/types";
import { createIntents, draftFieldsSchema, explicitConfirmation, preserveDraftClockPeriod, validateDraftFields, type CreateIntent } from "../query/create-input";
import type { LlmClient } from "./client";
import { parserPrompt } from "./parser-prompt";

const deleteTextFields = ["keyword", "startTime", "endTime", "endDateText", "dayPeriod", "selectionText", "versionText"];

const schema = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["query_events", "needs_clarification", "unsupported", "unclear", "casual_chat", ...createIntents, ...deleteIntents, ...switchIntents, "unsupported_delete"] },
    dateText: { type: "string" },
    fields: {
      ...draftFieldsSchema,
      properties: { ...draftFieldsSchema.properties, keyword: { type: "string" }, endDateText: { type: "string" } },
    },
  },
  required: ["intent", "dateText"],
  additionalProperties: false,
};

export class LlmParser {
  constructor(private readonly client: Pick<LlmClient, "generateJson">, private readonly model: string) {}

  async parse(input: ParserInput): Promise<ParserOutput> {
    const result = await this.client.generateJson(this.model, parserPrompt, input, schema);
    if (!result || typeof result !== "object" || Object.keys(result).some((key) => !["intent", "dateText", "fields"].includes(key)) ||
        !("intent" in result) || typeof result.intent !== "string" || !schema.properties.intent.enum.includes(result.intent) ||
        !("dateText" in result) || typeof result.dateText !== "string") {
      throw new Error("Invalid Calendar parser output.");
    }
    const { intent, dateText } = result;
    const rawFields = "fields" in result ? result.fields : undefined;
    if (intent === "casual_chat") {
      if (dateText || Object.keys(validateDraftFields(rawFields, input.currentMessage)).length) {
        throw new Error("Unexpected fields for casual chat.");
      }
      return scheduleReplyMisreadAsChat(input) ?? { intent };
    }
    if (isPlainCasualMessage(input.currentMessage)) {
      if (dateText && !input.currentMessage.includes(dateText)) throw new Error("Calendar date lacks original text.");
      if (deleteIntents.some((candidate) => candidate === intent)) validateDeleteFields(rawFields, input.currentMessage);
      else validateDraftFields(rawFields, input.currentMessage);
      return { intent: "casual_chat" };
    }
    // Clear read-only wording takes precedence if a model mistakes a queried event name for a write.
    const readOnly = isReadOnlyQuestion(input.currentMessage);
    if (readOnly && (intent === "create_event" || intent === "delete_event" || intent === "new_operation")) {
      const range = dateText.trim() && resolveDateRange(input, dateText.trim());
      return range ? { intent: "query_events", range } : { intent: "needs_clarification" };
    }
    if (deleteIntents.some((candidate) => candidate === intent)) {
      if (dateText && !input.currentMessage.includes(dateText)) throw new Error("Invalid delete date.");
      const fields = validateDeleteFields(rawFields, input.currentMessage);
      return { intent: intent as DeleteCommand["intent"], relationship: intent === "delete_event" ? "new" : "current", dateText, fields };
    }
    if (intent === "unsupported_delete" || switchIntents.some((candidate) => candidate === intent)) {
      if (dateText || Object.keys(validateDraftFields(rawFields, input.currentMessage)).length) {
        throw new Error("Unexpected fields for Calendar operation.");
      }
      return { intent: intent as typeof switchIntents[number] | "unsupported_delete" };
    }
    if (createIntents.some((candidate) => candidate === intent)) {
      const canRecoverDate = intent === "create_event" || intent === "update_draft";
      if (!canRecoverDate && dateText && !input.currentMessage.includes(dateText)) {
        throw new Error("Calendar draft date lacks original text.");
      }
      const fields = validateDraftFields(rawFields, input.currentMessage);
      const explicitOtherAction = /(?:另外|另行)\s*(?:新增|建立|安排|刪除)|(?:新增|建立|安排|刪除|取消)\s*另一\s*(?:筆|個|項)/.test(input.currentMessage);
      if (input.activePendingAction && explicitOtherAction && intent !== "create_event") {
        return { intent: "new_operation", relationship: "new", dateText: "", fields: {} };
      }
      return { intent: intent as CreateIntent, relationship: intent === "create_event" || intent === "new_operation" ? "new" : "current",
        dateText: canRecoverDate ? draftDateText(input, dateText, fields.title) : dateText,
        fields: canRecoverDate ? preserveDraftClockPeriod(fields, dateText, input.currentMessage) : fields };
    }
    if ("fields" in result) {
      const fields = validateDraftFields(result.fields, input.currentMessage);
      // A title-only create request is incomplete, but it is still a create draft.
      if (intent === "needs_clarification" && dateText === "" && fields.title && Object.keys(fields).length === 1 &&
          /^(?:(?:請)?(?:幫我|替我)|我(?:想要?|要))?\s*(?:安排|新增|建立|排入)/.test(input.currentMessage.trim())) {
        return { intent: "create_event", relationship: "new", dateText: draftDateText(input, dateText, fields.title), fields };
      }
      if (Object.keys(fields).length) {
        throw new Error("Unexpected Calendar draft fields.");
      }
    }
    if (intent === "query_events") {
      const active = input.activePendingAction;
      if (active?.actionType === "create" && active.status === "COLLECTING" && !active.switchTo) {
        const message = input.currentMessage.trim();
        const draftDate = draftDateText(input, "");
        if (draftDate && message.startsWith(draftDate)) {
          const clock = message.slice(draftDate.length).trim();
          const date = resolveDraftDatePhrase(input, draftDate);
          // A bare date and unambiguous clock can answer a collecting draft. Queries keep their wording.
          if (clockOptions(clock, date, input.timezone).length === 1) {
            const field = active.clockPeriod?.field ?? "startTime";
            return { intent: "update_draft", relationship: "current", dateText: draftDate, fields: { [field]: clock } };
          }
        }
      }
      const range = dateText.trim() && resolveDateRange(input, dateText.trim());
      return range ? { intent, range } : { intent: "needs_clarification" };
    }
    if (dateText === "" && (intent === "needs_clarification" || intent === "unsupported" || intent === "unclear")) {
      return { intent };
    }
    throw new Error("Invalid Calendar parser output.");
  }
}

function scheduleReplyMisreadAsChat(input: ParserInput): ParserOutput | undefined {
  const text = input.currentMessage.trim().replace(/[。！!？?～~…\s]+$/u, "");
  const dateText = draftDateText(input, "");
  const hasQueryClause = input.currentMessage.split(/[，,。！？!?；;]+/).some((clause) => {
    const request = clause.trim().replace(/^(?:可以|能不能|能否)(?:請)?/, "");
    return /(?:行程|行事曆|會議)/.test(request) && isReadOnlyQuestion(request);
  });
  if (hasQueryClause) {
    const range = dateText && resolveDateRange(input, dateText);
    return range ? { intent: "query_events", range } : { intent: "needs_clarification" };
  }

  const active = input.activePendingAction;
  if (!active || active.status === "EXECUTING") return undefined;
  if (active.switchTo) {
    if (/^(?:繼續原操作|取消切換|不要切換)$/.test(text)) return { intent: "keep_operation" };
    if (/^(?:切換|切換至新操作|切換到新操作)$/.test(text)) return { intent: "switch_operation" };
  }
  if (/^取消(?:(?:目前|這次|這個)?(?:草稿|操作))?[。!]*$/.test(input.currentMessage.trim().normalize("NFKC"))) {
    return { intent: "cancel_draft", relationship: "current", dateText: "", fields: {} };
  }
  if (!active.switchTo && explicitConfirmation(text, active.actionType)) {
    return { intent: "confirm_draft", relationship: "current", dateText: "", fields: {} };
  }
  if (active.actionType !== "create" || active.status !== "COLLECTING" || active.switchTo) return undefined;
  const supplement = { intent: "update_draft", relationship: "current" } as const;
  if (dateText && text === dateText) return { ...supplement, dateText, fields: {} };
  if (parseDuration(text) !== undefined) return { ...supplement, dateText: "", fields: { durationText: text } };
  const dayPeriod = normalizeClockPeriod(text);
  if (dayPeriod) return { ...supplement, dateText: "", fields: { dayPeriod } };
  const clock = dateText && text.startsWith(dateText) ? text.slice(dateText.length).trim() : text;
  // UTC is used here only to recognize clock syntax. The draft workflow resolves the actual date and timezone.
  if (clockOptions(clock, "2000-01-01", "UTC").length) {
    return { ...supplement, dateText, fields: { [active.clockPeriod?.field ?? "startTime"]: clock } };
  }
  return undefined;
}

function isPlainCasualMessage(message: string): boolean {
  if (/行事曆|行程|空檔|排程|新增|安排|排進|幫我|替我|刪除|刪掉|改期|改成|改為|改到|確認|取消|切換/.test(message)) {
    return false;
  }
  const clauses = message.split(/[，,。！？!?；;、～~…]+/u).map((clause) => clause.trim()).filter(Boolean);
  const greeting = /^(?:嗨|哈囉|你好|早安|午安|晚安|hi|hello|在嗎|(?:哥哥|寶寶|小狗|管家)(?:在嗎)?)$/i;
  const sharing = /^(?:(?:哥哥|寶寶|管家)\s*)?(?:我\s*)?(?:(?:今天|現在|真的|有點)\s*)*(?:好累|很累|太累|累了|好睏|(?:好|很)?不舒服|頭暈|不想(?:動|讀|看|寫|工作|做)|想休息|不要再勸|才(?:讀|看|寫)|終於(?:做完|讀完|寫完))/;
  // Every clause must look social so an explicit scheduling follow-up can still reach its workflow.
  return clauses.length > 0 && clauses.every((clause) => greeting.test(clause) || sharing.test(clause));
}

function validateDeleteFields(value: unknown, message: string): DeleteCommand["fields"] {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid delete fields.");
  for (const [key, field] of Object.entries(value)) {
    if (!deleteTextFields.includes(key) || typeof field !== "string" || !field.trim() || !message.includes(field) ||
        (key === "dayPeriod" && field !== "上午" && field !== "下午")) {
      throw new Error("Invalid delete field.");
    }
  }
  return value as DeleteCommand["fields"];
}

function isReadOnlyQuestion(message: string): boolean {
  const text = message.trim();
  if (/^(?:(?:請)?(?:幫我|替我)?\s*)?(?:新增|建立|安排|刪除|刪掉|取消)/.test(text)) return false;
  const asksToRead = /^(?:(?:請)?(?:幫我|替我)?\s*(?:查(?:一下|詢|看|查|(?=.{0,24}(?:行程|行事曆|會議)))|看(?:看|一下))|(?:請問)?[^，。？！?]{0,24}(?:有沒有|有什麼|有哪些)(?:行程|會議|事(?:情)?)\s*[？?。]*$)/.test(text);
  const alsoWrites = /(?:[，,。；;]|順便|然後)\s*(?:幫我|請)?(?:新增|建立|安排|刪除|刪掉|取消)/.test(text);
  return asksToRead && !alsoWrites;
}
