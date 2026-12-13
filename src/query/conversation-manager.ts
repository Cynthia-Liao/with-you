import type { MessageInput, ParserInput } from "./types";

export function buildParserInput(message: MessageInput, timezone: string): ParserInput {
  return { currentMessage: message.text, now: message.receivedAt, timezone };
}
