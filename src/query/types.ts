import type { CalendarEvent, TimeRange } from "../calendar/types";
import type { ActiveStatus, PendingAction } from "../pending/types";
import type { CreateIntent, DraftFields } from "./create-input";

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
  | { intent: CreateIntent; relationship: "new" | "current"; dateText: string; fields: DraftFields }
  | { intent: "needs_clarification" | "unsupported" | "unclear" };

export type CreateResponse =
  | { type: "draft_missing"; fields: string[] }
  | { type: "draft_clarification"; question: string }
  | { type: "draft_slots"; slots: TimeRange[]; duration: number; conflict?: TimeRange; version: number; timezone: string }
  | { type: "draft_no_slots"; busy: TimeRange[]; search: TimeRange; duration: number; conflict?: TimeRange; timezone: string }
  | { type: "draft_ready"; title: string; range: TimeRange; version: number; timezone: string }
  | { type: "draft_notice"; reason: "invalid_selection" | "cancelled" | "blocked" | "stale" | "inactive" | "confirmation_only" };

export type ResponseContext =
  | CreateResponse
  | { type: "query_result"; range: TimeRange; timezone: string; events: CalendarEvent[] }
  | { type: "clarification"; reason: "date" | "intent" }
  | { type: "unsupported" }
  | { type: "error"; source: "parser" | "calendar" | "draft" };
