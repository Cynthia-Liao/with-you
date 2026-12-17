import type { LlmParser } from "../llm/parser";
import type { ResponseAudience, ResponseGenerator } from "../llm/response-generator";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import { buildParserInput } from "./conversation-manager";
import type { ButtonCommand, ConfirmationControls, MessageInput, ParserInput, ParserOutput, ResponseContext } from "./types";
import type { WorkflowManager } from "./workflow-manager";
import type { PendingAction } from "../pending/types";

type Notify = (content: string, controls?: ConfirmationControls) => Promise<void>;
export type HandleMessage = (message: MessageInput, notify: Notify) => Promise<void>;
export type HandleInteraction = (command: ButtonCommand, notify: Notify) => Promise<void>;

export function controlsFor(context: ResponseContext): ConfirmationControls | undefined {
  if (context.type === "switch_result") return controlsFor(context.response);
  if (context.type === "delete_ready" || context.type === "switch_prompt") return context.controls;
  if (context.type === "draft_ready") return { actionId: context.actionId, version: context.version };
  return undefined;
}

async function reply(context: ResponseContext, generator: Pick<ResponseGenerator, "generate">, notify: Notify,
  audience: ResponseAudience): Promise<void> {
  const content = await generator.generate(context, audience);
  const controls = controlsFor(context);
  if (controls) await notify(content, controls);
  else await notify(content);
}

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
    let input: ParserInput;
    try {
      active = pending?.findActive(message.userId);
      input = buildParserInput(message, timezone, { findActive: () => active });
    } catch {
      await reply({ type: "error", source: "draft" }, generator, notify, { userId: message.userId });
      return;
    }
    try {
      parsed = await parser.parse(input);
    } catch {
      // Invalid or failed parsing never reaches the workflow.
    }
    const context: ResponseContext = parsed
      ? await workflow.handleParsed(parsed, timezone, { message, active })
      : { type: "error", source: "parser" };
    const detailedQuery = context.type === "query_result" && /詳細|詳情|細節|完整|明細|逐筆|起訖|起迄|結束|時長|多久|幾點到幾點|detail/i
      .test(message.text.normalize("NFKC"));
    await reply(context, generator, notify, { userId: message.userId, detailedQuery, now: Date.parse(message.receivedAt) });
  };
}

export function createInteractionHandler(
  timezone: string,
  workflow: Pick<WorkflowManager, "handleButton">,
  generator: Pick<ResponseGenerator, "generate">,
): HandleInteraction {
  return async (command, notify) => reply(await workflow.handleButton(command, timezone), generator, notify, { userId: command.userId });
}
