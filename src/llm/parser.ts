import { resolveDateRange } from "../query/date-range";
import type { ParserInput, ParserOutput } from "../query/types";
import type { LlmClient } from "./client";
import { parserPrompt } from "./parser-prompt";

const schema = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["query_events", "needs_clarification", "unsupported", "unclear"] },
    dateText: { type: "string" },
  },
  required: ["intent", "dateText"],
  additionalProperties: false,
};

export class LlmParser {
  constructor(private readonly client: Pick<LlmClient, "generateJson">, private readonly model: string) {}

  async parse(input: ParserInput): Promise<ParserOutput> {
    const result = await this.client.generateJson(this.model, parserPrompt, input, schema);
    if (!result || typeof result !== "object" || Object.keys(result).length !== 2 ||
        !("intent" in result) || !("dateText" in result) || typeof result.dateText !== "string") {
      throw new Error("Invalid Calendar parser output.");
    }
    const { intent, dateText } = result;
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
