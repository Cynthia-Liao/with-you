import { isActive } from "../pending/types";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import { pendingClockPeriod } from "./create-draft";
import type { MessageInput, ParserInput } from "./types";

export function buildParserInput(
  message: MessageInput,
  timezone: string,
  repository?: Pick<PendingActionRepository, "findActive">,
  now = new Date(),
): ParserInput {
  const input: ParserInput = { currentMessage: message.text, now: message.receivedAt, timezone };
  const action = repository?.findActive(message.userId);
  if (action && action.channelId === message.channelId && isActive(action.status) &&
      (action.expiresAt === null || Date.parse(action.expiresAt) > now.getTime())) {
    const clock = action.actionType === "create" && action.status === "COLLECTING" && !action.pendingSwitch
      ? pendingClockPeriod(action.payload, timezone) : undefined;
    input.activePendingAction = { actionType: action.actionType, status: action.status,
      ...(clock && { clockPeriod: { field: clock.field, text: clock.text } }),
      ...(action.pendingSwitch && { switchTo: action.pendingSwitch.draft.actionType }) };
  }
  return input;
}
