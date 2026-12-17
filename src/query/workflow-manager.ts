import { type CalendarService, validateTimeRange } from "../calendar/calendar-service";
import { switchPrompt, type ActionSwitchWorkflow } from "./action-switch-workflow";
import { isUnsupportedDelete } from "./delete-input";
import type { DeleteEventWorkflow } from "./delete-workflow";
import { readVersion, type CreateEventWorkflow, type DraftTurn } from "./create-workflow";
import type { ConfirmationWorkflow } from "./confirmation-workflow";
import { explicitConfirmation } from "./create-input";
import type { ActionReference } from "../pending/types";
import type { ButtonCommand, CreateCommand, ParserOutput, ResponseContext } from "./types";

export class WorkflowManager {
  constructor(
    private readonly calendar: Pick<CalendarService, "listEvents">,
    private readonly createWorkflow?: Pick<CreateEventWorkflow, "handle" | "present">,
    private readonly confirmation?: Pick<ConfirmationWorkflow, "handle">,
    private readonly deletes?: Pick<DeleteEventWorkflow, "handle" | "present">,
    private readonly switching?: Pick<ActionSwitchWorkflow, "handle" | "propose">,
    private readonly wasPresented?: (action: ActionReference, receivedAt: string) => boolean,
  ) {}

  async handleParsed(parsed: ParserOutput, timezone: string, turn?: DraftTurn): Promise<ResponseContext> {
    if (parsed.intent === "casual_chat") {
      return turn ? { type: "casual_chat", currentMessage: turn.message.text } : { type: "unsupported" };
    }
    if (parsed.intent === "unsupported_delete") return { type: "delete_notice", reason: "unsupported" };
    if (parsed.intent === "keep_operation" || parsed.intent === "switch_operation") {
      return this.handleTextSwitch(parsed.intent === "switch_operation", timezone, turn);
    }
    if ("relationship" in parsed) {
      if (!turn) return { type: "unsupported" };
      const { message, active } = turn;
      const deleteRequest = parsed.intent === "delete_event" || parsed.intent === "update_delete" || parsed.intent === "select_event";
      if (deleteRequest && isUnsupportedDelete(message.text)) return { type: "delete_notice", reason: "unsupported" };
      if (active && active.channelId !== message.channelId) return { type: "draft_notice", reason: "other_channel" };
      if (active?.pendingSwitch && parsed.intent !== "cancel_draft") return switchPrompt(active);
      if (this.switching && active && (parsed.intent === "create_event" || parsed.intent === "delete_event")) {
        return this.switching.propose(parsed, timezone, turn, active);
      }
      if (parsed.intent === "confirm_draft" && this.confirmation) {
        const explicit = explicitConfirmation(message.text, active?.actionType);
        if (!active || !explicit || (explicit.version !== undefined && explicit.version !== active.version) ||
            Date.parse(message.receivedAt) < Date.parse(active.updatedAt) ||
            parsed.dateText || Object.keys(parsed.fields).some((field) => field !== "versionText")) {
          return { type: "confirmation_notice", reason: "invalid" };
        }
        if (active.status === "AWAITING_CONFIRMATION" && this.wasPresented?.(active, message.receivedAt) === false) {
          // A failed send or restart may leave a valid draft whose latest summary was never seen.
          return (active.actionType === "create" ? this.createWorkflow?.present(active, timezone)
            : this.deletes?.present(active, timezone)) ?? { type: "confirmation_notice", reason: "invalid" };
        }
        return this.handleButton({ actionId: active.id, version: active.version,
          userId: message.userId, channelId: message.channelId, kind: active.actionType, operation: "confirm" }, timezone);
      }
      if (parsed.intent === "cancel_draft" && active && this.confirmation) {
        if (parsed.fields.versionText && readVersion(parsed.fields.versionText) !== active.version) {
          return { type: "draft_notice", reason: "stale" };
        }
        return this.handleButton({ actionId: active.id, version: active.version,
          userId: message.userId, channelId: message.channelId, kind: active.actionType, operation: "cancel" }, timezone);
      }
      if (active && (parsed.intent === "select_slot" || parsed.intent === "select_event") &&
          Date.parse(message.receivedAt) < Date.parse(active.updatedAt)) {
        return { type: "draft_notice", reason: "stale" };
      }
      if (deleteRequest) return this.deletes?.handle(parsed, timezone, turn) ?? { type: "unsupported" };
      return this.createWorkflow?.handle(parsed as CreateCommand, timezone, turn) ?? { type: "unsupported" };
    }
    switch (parsed.intent) {
      case "needs_clarification":
        return { type: "clarification", reason: "date" };
      case "unclear":
        return { type: "clarification", reason: "intent" };
      case "unsupported":
        return { type: "unsupported" };
      case "query_events":
        try {
          validateTimeRange(parsed.range);
        } catch {
          return { type: "clarification", reason: "date" };
        }
        try {
          const events = await this.calendar.listEvents(parsed.range);
          return { type: "query_result", range: parsed.range, timezone, events };
        } catch {
          return { type: "error", source: "calendar" };
        }
    }
  }

  private handleTextSwitch(switchAction: boolean, timezone: string, turn?: DraftTurn): Promise<ResponseContext> {
    const active = turn?.active;
    if (!turn || !active) return Promise.resolve({ type: "confirmation_notice", reason: "invalid" });
    const text = turn.message.text.normalize("NFKC").trim();
    const choice = switchAction
      ? /^(?:(?:請|好[,、\s]*)?切換(?:至新操作|到新操作)?|取消原(?:本)?操作(?:並|再|然後)切換)[。!]*$/
      : /^(?:繼續原(?:本)?(?:的)?操作|保留原(?:本)?(?:的)?操作|取消切換|不要切換)[。!]*$/;
    if (!choice.test(text) || Date.parse(turn.message.receivedAt) < Date.parse(active.updatedAt)) {
      return Promise.resolve({ type: "confirmation_notice", reason: "invalid" });
    }
    if (active.pendingSwitch && this.wasPresented?.(active, turn.message.receivedAt) === false &&
        active.channelId === turn.message.channelId) return Promise.resolve(switchPrompt(active));
    return this.handleButton({ actionId: active.id, version: active.version, kind: "switch",
      userId: turn.message.userId, channelId: turn.message.channelId, operation: switchAction ? "switch" : "keep" }, timezone);
  }

  async handleButton(command: ButtonCommand, timezone: string): Promise<ResponseContext> {
    if (command.operation === "keep" || command.operation === "switch") {
      return this.switching?.handle(command, timezone) ?? { type: "confirmation_notice", reason: "invalid" };
    }
    return this.confirmation?.handle(command, timezone) ?? { type: "confirmation_notice", reason: "invalid" };
  }
}
