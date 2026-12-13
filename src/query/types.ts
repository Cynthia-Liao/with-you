import type { CalendarEvent, TimeRange } from "../calendar/types";
import type { ActiveStatus, PendingAction } from "../pending/types";
import type { ReminderSyncResult, ReminderType } from "../reminder/types";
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

export interface ConfirmationControls {
  actionId: string;
  version: number;
}

export interface ButtonCommand extends ConfirmationControls {
  userId: string;
  channelId: string;
  operation: "confirm" | "cancel";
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
  | { type: "draft_ready"; title: string; range: TimeRange; actionId: string; version: number; timezone: string }
  | { type: "draft_notice"; reason: "invalid_selection" | "cancelled" | "blocked" | "other_channel" | "stale" | "inactive" | "confirmation_only" };

export type ConfirmationResponse =
  | { type: "event_created"; event: CalendarEvent; timezone: string; reminders?: ReminderSyncResult }
  | { type: "event_write_failed"; authorization: boolean }
  | { type: "confirmation_notice"; reason: "invalid" | "already_completed" | "unknown" | "conflict" };

export type ResponseContext =
  | CreateResponse
  | ConfirmationResponse
  | { type: "query_result"; range: TimeRange; timezone: string; events: CalendarEvent[] }
  | { type: "reminder"; title: string; startTime: string; reminderType: ReminderType; minutesUntilStart: number; timezone: string }
  | { type: "clarification"; reason: "date" | "intent" }
  | { type: "unsupported" }
  | { type: "error"; source: "parser" | "calendar" | "draft" };
