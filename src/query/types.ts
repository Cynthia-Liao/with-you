import type { CalendarEvent, TimeRange } from "../calendar/types";
import type { ActiveStatus, PendingAction } from "../pending/types";

export interface MessageInput {
  userId: string;
  channelId: string;
  messageId: string;
  text: string;
  receivedAt: string;
}

export interface ParserInput {
  currentMessage: string;
  now: string;
  timezone: string;
  activePendingAction?: { actionType: PendingAction["actionType"]; status: ActiveStatus };
}

export type ParserOutput =
  | { intent: "query_events"; range: TimeRange }
  | { intent: "needs_clarification" | "unsupported" | "unclear" };

export type ResponseContext =
  | { type: "query_result"; range: TimeRange; timezone: string; events: CalendarEvent[] }
  | { type: "clarification"; reason: "date" | "intent" }
  | { type: "unsupported" }
  | { type: "error"; source: "parser" | "calendar" };
