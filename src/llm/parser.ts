import { resolveDateRange } from "../query/date-range";
import type { ParserInput, ParserOutput } from "../query/types";
import { createIntents, draftFieldsSchema, validateDraftFields, type CreateIntent } from "../query/create-input";
import type { LlmClient } from "./client";
import { parserPrompt } from "./parser-prompt";

const schema = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["query_events", "needs_clarification", "unsupported", "unclear", ...createIntents] },
    dateText: { type: "string" },
    fields: draftFieldsSchema,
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
    if (createIntents.some((candidate) => candidate === intent)) {
      if (dateText && !input.currentMessage.includes(dateText)) {
        throw new Error("Calendar draft date lacks original text.");
      }
      const fields = validateDraftFields("fields" in result ? result.fields : undefined, input.currentMessage);
      const explicitOtherAction = /(?:另外|另行)\s*(?:新增|建立|安排|刪除)|(?:新增|建立|安排|刪除|取消)\s*另一\s*(?:筆|個|項)/.test(input.currentMessage);
      if (input.activePendingAction && explicitOtherAction && intent !== "create_event") {
        return { intent: "new_operation", relationship: "new", dateText: "", fields: {} };
      }
      return { intent: intent as CreateIntent, relationship: intent === "create_event" || intent === "new_operation" ? "new" : "current", dateText, fields };
    }
    if ("fields" in result) {
      const fields = validateDraftFields(result.fields, input.currentMessage);
      // A title-only create request is incomplete, but it is still a create draft.
      if (intent === "needs_clarification" && dateText === "" && fields.title && Object.keys(fields).length === 1 &&
          /^(?:(?:請)?(?:幫我|替我)|我(?:想要?|要))?\s*(?:安排|新增|建立|排入)/.test(input.currentMessage.trim())) {
        return { intent: "create_event", relationship: "new", dateText, fields };
      }
      if (Object.keys(fields).length) {
        throw new Error("Unexpected Calendar draft fields.");
      }
    }
    if (intent === "query_events" && dateText.trim()) {
      const range = resolveDateRange(input, dateText.trim());
      return range ? { intent, range } : { intent: "needs_clarification" };
    }
    if (dateText === "" && (intent === "needs_clarification" || intent === "unsupported" || intent === "unclear")) {
      return { intent };
    }
    throw new Error("Invalid Calendar parser output.");
  }
}
