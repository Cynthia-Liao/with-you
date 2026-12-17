import { type ActionReference, type PendingAction } from "../pending/types";
import { PendingActionError, type PendingActionWorkflow } from "../pending/workflow";
import { DraftInputError, editDraft } from "./create-draft";
import type { CreateEventWorkflow, DraftTurn } from "./create-workflow";
import { prepareDelete } from "./delete-input";
import type { DeleteEventWorkflow } from "./delete-workflow";
import type { ButtonCommand, CreateCommand, DeleteCommand, ResponseContext } from "./types";

export class ActionSwitchWorkflow {
  constructor(
    private readonly allowedUserId: string,
    private readonly pending: Pick<PendingActionWorkflow, "getWaiting" | "proposeSwitch" | "resolveSwitch">,
    private readonly creates: Pick<CreateEventWorkflow, "resume" | "present">,
    private readonly deletes: Pick<DeleteEventWorkflow, "resume" | "present">,
  ) {}

  async propose(command: CreateCommand | DeleteCommand, timezone: string, turn: DraftTurn, active: PendingAction): Promise<ResponseContext> {
    const { message } = turn;
    if (active.userId !== message.userId || message.userId !== this.allowedUserId) return invalid();
    if (active.channelId !== message.channelId) return { type: "draft_notice", reason: "other_channel" };
    if (active.status === "EXECUTING") return { type: "switch_executing" };
    try {
      const current = this.pending.getWaiting(active);
      if (current.pendingSwitch) return switchPrompt(current);
      const request: NonNullable<PendingAction["pendingSwitch"]> = command.intent === "delete_event"
        ? prepareDeleteSwitch(command, turn, timezone)
        : prepareCreateSwitch(command as CreateCommand, timezone, message.receivedAt);
      return switchPrompt(this.pending.proposeSwitch(current, request));
    } catch (error) {
      if (error instanceof DraftInputError) {
        return { type: "draft_clarification", reason: error.message };
      }
      return error instanceof PendingActionError ? invalid() : { type: "error", source: "draft" };
    }
  }

  async handle(command: ButtonCommand, timezone: string): Promise<ResponseContext> {
    const { userId, channelId, version, actionId, operation } = command;
    if (userId !== this.allowedUserId || (operation !== "switch" && operation !== "keep")) return invalid();
    const reference: ActionReference = { id: actionId, userId, channelId, version };
    const switched = operation === "switch";
    let next;
    let request;
    try {
      const current = this.pending.getWaiting(reference);
      if (!current.pendingSwitch) return invalid();
      request = current.pendingSwitch;
      next = this.pending.resolveSwitch(current, switched);
    } catch (error) {
      return error instanceof PendingActionError ? invalid() : { type: "error", source: "draft" };
    }
    let response: ResponseContext;
    try {
      if (next.actionType === "create") {
        response = switched ? await this.creates.resume(next, timezone, request.question) : await this.creates.present(next, timezone);
      } else {
        response = switched ? await this.deletes.resume(next, timezone, request.requestedAt, request.question) : this.deletes.present(next, timezone);
      }
    } catch {
      response = { type: "error", source: "draft" };
    }
    return { type: "switch_result", switched, response };
  }
}

function prepareCreateSwitch(command: CreateCommand, timezone: string, now: string): NonNullable<PendingAction["pendingSwitch"]> {
  const { payload, question } = editDraft({}, command.fields, command.dateText, now, timezone);
  return { draft: { actionType: "create", payload }, question, requestedAt: now };
}

function prepareDeleteSwitch(command: DeleteCommand, { message }: DraftTurn, timezone: string): NonNullable<PendingAction["pendingSwitch"]> {
  const { payload, question } = prepareDelete(command, message, timezone);
  return { draft: { actionType: "delete", payload }, question, requestedAt: message.receivedAt };
}

export function switchPrompt(action: PendingAction): ResponseContext {
  if (!action.pendingSwitch) return invalid();
  return { type: "switch_prompt", from: action.actionType, to: action.pendingSwitch.draft.actionType,
    controls: { actionId: action.id, version: action.version, kind: "switch" } };
}

function invalid(): ResponseContext {
  return { type: "confirmation_notice", reason: "invalid" };
}
