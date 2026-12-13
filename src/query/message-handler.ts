import type { LlmParser } from "../llm/parser";
import type { ResponseGenerator } from "../llm/response-generator";
import { buildParserInput } from "./conversation-manager";
import type { MessageInput, ParserOutput, ResponseContext } from "./types";
import type { WorkflowManager } from "./workflow-manager";

export type HandleMessage = (message: MessageInput, notify: (content: string) => Promise<void>) => Promise<void>;

export function createMessageHandler(
  timezone: string,
  parser: Pick<LlmParser, "parse">,
  workflow: Pick<WorkflowManager, "handleParsed">,
  generator: Pick<ResponseGenerator, "generate">,
): HandleMessage {
  return async (message, notify) => {
    const input = buildParserInput(message, timezone);
    let parsed: ParserOutput | undefined;
    try {
      parsed = await parser.parse(input);
    } catch {
      // Invalid or failed parsing never reaches the workflow.
    }
    const context: ResponseContext = parsed
      ? await workflow.handleParsed(parsed, input.timezone)
      : { type: "error", source: "parser" };
    await notify(await generator.generate(context));
  };
}
