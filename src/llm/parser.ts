import { clockOptions } from "../calendar/scheduling-policy";
import { draftDateText, resolveDateRange, resolveDraftDatePhrase } from "../query/date-range";
import { deleteIntents, switchIntents, type DeleteCommand, type ParserInput, type ParserOutput } from "../query/types";
import { createIntents, draftFieldsSchema, preserveDraftClockPeriod, validateDraftFields, type CreateIntent } from "../query/create-input";
import type { LlmClient } from "./client";
import { parserPrompt } from "./parser-prompt";

const deleteTextFields = ["keyword", "startTime", "endTime", "endDateText", "dayPeriod", "selectionText", "versionText"];

const schema = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["query_events", "needs_clarification", "unsupported", "unclear", ...createIntents, ...deleteIntents, ...switchIntents, "unsupported_delete"] },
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
        !("intent" in result) || !("dateText" in result) || typeof result.dateText !== "string") {
      throw new Error("Invalid Calendar parser output.");
    }
    const { intent, dateText } = result;
    const rawFields = "fields" in result ? result.fields : undefined;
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
  const asksToRead = /^(?:(?:請)?(?:幫我|替我)?\s*(?:查(?:一下|詢|看|查)|看(?:看|一下))|(?:請問)?[^，。？！?]{0,24}(?:有沒有|有什麼|有哪些)(?:行程|會議|事(?:情)?)\s*[？?。]*$)/.test(text);
  const alsoWrites = /(?:[，,。；;]|順便|然後)\s*(?:幫我|請)?(?:新增|建立|安排|刪除|刪掉|取消)/.test(text);
  return asksToRead && !alsoWrites;
}
