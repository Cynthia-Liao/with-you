import type { LlmParser } from "../llm/parser";
import type { ResponseGenerator } from "../llm/response-generator";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import { buildParserInput } from "./conversation-manager";
import type { MessageInput, ParserOutput, ResponseContext } from "./types";
import type { WorkflowManager } from "./workflow-manager";
import type { PendingAction } from "../pending/types";

export type HandleMessage = (message: MessageInput, notify: (content: string) => Promise<void>) => Promise<void>;

export function createMessageHandler(
  timezone: string,
  parser: Pick<LlmParser, "parse">,
  workflow: Pick<WorkflowManager, "handleParsed">,
  generator: Pick<ResponseGenerator, "generate">,
  pending?: Pick<PendingActionRepository, "findActive">,
): HandleMessage {
  return async (message, notify) => {
    let parsed: ParserOutput | undefined;
    let active: PendingAction | undefined;
    try {
      active = pending?.findActive(message.userId);
      parsed = await parser.parse(buildParserInput(message, timezone, { findActive: () => active }));
    } catch {
      // Invalid or failed parsing never reaches the workflow.
    }
    const context: ResponseContext = parsed
      ? await workflow.handleParsed(parsed, timezone, { message, active })
      : { type: "error", source: "parser" };
    await notify(await generator.generate(context));
  };
}
