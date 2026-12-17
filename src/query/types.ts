import type { CalendarEvent, DeleteEventSummary, TimeRange } from "../calendar/types";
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
  activePendingAction?: {
    actionType: PendingAction["actionType"];
    status: ActiveStatus;
    switchTo?: PendingAction["actionType"];
    clockPeriod?: { field: "startTime" | "endTime"; text: string };
  };
}

export interface ConfirmationControls {
  actionId: string;
  version: number;
  kind?: "create" | "delete" | "switch";
}

export interface ButtonCommand extends ConfirmationControls {
  userId: string;
  channelId: string;
  operation: "confirm" | "cancel" | "keep" | "switch";
}

export const deleteIntents = ["delete_event", "update_delete", "select_event"] as const;
export const switchIntents = ["keep_operation", "switch_operation"] as const;

export interface DeleteCommand {
  intent: typeof deleteIntents[number];
  relationship: "new" | "current";
  dateText: string;
  fields: {
    keyword?: string;
    startTime?: string;
    endTime?: string;
    endDateText?: string;
    dayPeriod?: "上午" | "下午";
    selectionText?: string;
    versionText?: string;
  };
}

export type CreateCommand = { intent: CreateIntent; relationship: "new" | "current"; dateText: string; fields: DraftFields };

export type ParserOutput =
  | { intent: "query_events"; range: TimeRange }
  | CreateCommand
  | DeleteCommand
  | { intent: typeof switchIntents[number] | "unsupported_delete" }
  | { intent: "needs_clarification" | "unsupported" | "unclear" | "casual_chat" };

export type CreateResponse =
  | { type: "draft_missing"; fields: string[]; knownStart?: { time: string; timezone: string } }
  | { type: "draft_clarification"; reason: string; clockChoices?: { times: readonly [string, string]; timezone: string } }
  | { type: "draft_slots"; slots: TimeRange[]; duration: number; conflict?: TimeRange; version: number; timezone: string }
  | { type: "draft_no_slots"; busy: TimeRange[]; search: TimeRange; duration: number; conflict?: TimeRange; timezone: string }
  | { type: "draft_ready"; title: string; range: TimeRange; actionId: string; version: number; timezone: string }
  | { type: "draft_notice"; reason: "invalid_selection" | "cancelled" | "blocked" | "other_channel" | "stale" | "inactive" | "confirmation_only" };

export type ConfirmationResponse =
  | { type: "event_created"; event: CalendarEvent; timezone: string; reminders?: ReminderSyncResult }
  | { type: "event_write_failed"; authorization: boolean }
  | { type: "confirmation_notice"; reason: "invalid" | "already_completed" | "unknown" | "conflict" };

export type DeleteResponse =
  | { type: "delete_empty"; range: TimeRange; timezone: string }
  | { type: "delete_candidates"; events: DeleteEventSummary[]; version: number; timezone: string }
  | { type: "delete_ready"; event: DeleteEventSummary; changed?: boolean; controls: ConfirmationControls; timezone: string }
  | { type: "delete_result"; outcome: "deleted" | "already_absent" | "verified_absent"; event: DeleteEventSummary; cleanupFailed: boolean; timezone: string }
  | { type: "delete_notice"; reason: "unsupported" | "invalid_selection" | "ineligible" | "absent" | "refresh_unavailable" |
      "failed" | "authorization" | "unknown" | "already_handled" };

export type ResponseContext =
  | CreateResponse
  | ConfirmationResponse
  | DeleteResponse
  | { type: "switch_prompt"; from: PendingAction["actionType"]; to: PendingAction["actionType"]; controls: ConfirmationControls }
  | { type: "switch_executing" }
  | { type: "switch_result"; switched: boolean; response: ResponseContext }
  | { type: "pending_expired" }
  | { type: "casual_chat"; currentMessage: string }
  | { type: "query_result"; range: TimeRange; timezone: string; events: CalendarEvent[] }
  | { type: "reminder"; title: string; startTime: string; reminderType: ReminderType; minutesUntilStart: number; timezone: string }
  | { type: "clarification"; reason: "date" | "intent" }
  | { type: "unsupported" }
  | { type: "error"; source: "parser" | "calendar" | "draft" };
