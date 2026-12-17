import type { CalendarService } from "../calendar/calendar-service";
import { clockOptions, localDate, numeral, windowFor } from "../calendar/scheduling-policy";
import { contains, durationMinutes as minutesBetween, eventEnd } from "../calendar/time";
import type { TimeRange } from "../calendar/types";
import { isDeepStrictEqual } from "node:util";
import type { CreateEventPayload, PendingAction } from "../pending/types";
import { PendingActionError, type PendingActionWorkflow } from "../pending/workflow";
import { assignTimes, DraftInputError, editDraft, pendingClockPeriod } from "./create-draft";
import type { CreateCommand, CreateResponse, MessageInput, ResponseContext } from "./types";

type CreateAction = Extract<PendingAction, { actionType: "create" }>;
export interface DraftTurn {
  message: MessageInput;
  active?: PendingAction;
}

export class CreateEventWorkflow {
  constructor(
    private readonly calendar: Pick<CalendarService, "checkConflict" | "findAvailableSlots">,
    private readonly pending: Pick<PendingActionWorkflow, "create" | "getWaiting" | "update" | "cancel">,
  ) {}

  async handle(command: CreateCommand, timezone: string, turn: DraftTurn): Promise<ResponseContext> {
    try {
      return await this.handleTurn(command, timezone, turn);
    } catch (error) {
      if (error instanceof DraftInputError) {
        return { type: "draft_clarification", reason: error.message };
      }
      if (error instanceof PendingActionError) {
        if (error.code === "ACTIVE_EXISTS") return notice("blocked");
        if (error.code === "EXPIRED" || error.code === "NOT_FOUND") return notice("inactive");
        if (error.code === "STALE_VERSION" || error.code === "INVALID_STATE") return notice("stale");
      }
      return { type: "error", source: "draft" };
    }
  }

  private async handleTurn(command: CreateCommand, timezone: string, { message, active }: DraftTurn): Promise<ResponseContext> {
    if (command.intent === "new_operation") {
      return active ? notice(active.channelId === message.channelId ? "blocked" : "other_channel") : { type: "unsupported" };
    }
    if (command.intent === "create_event") {
      if (active) return notice(active.channelId === message.channelId ? "blocked" : "other_channel");
      const { payload, question } = editDraft({}, command.fields, command.dateText, message.receivedAt, timezone);
      const saved = this.pending.create(message, { actionType: "create", payload });
      if (saved.actionType !== "create") throw new Error("Unexpected draft type.");
      return this.resume(saved, timezone, question);
    }
    if (!active) return notice("inactive");
    if (active.channelId !== message.channelId) {
      return notice("other_channel");
    }
    if (active.userId !== message.userId || active.actionType !== "create") {
      return notice("blocked");
    }
    const saved = this.pending.getWaiting(active);
    if (saved.actionType !== "create") return notice("blocked");
    const { versionText } = command.fields;
    if (versionText && readVersion(versionText) !== saved.version) return notice("stale");

    switch (command.intent) {
      case "cancel_draft":
        this.pending.cancel(saved);
        return notice("cancelled");
      case "confirm_draft":
        return saved.status === "AWAITING_CONFIRMATION" ? notice("confirmation_only") : notice("stale");
      case "select_slot":
        return this.selectSlot(saved, command, timezone, message.receivedAt);
      case "resolve_ambiguity":
        if (!command.fields.resolution) {
          return { type: "draft_clarification", reason: "resolution_choice" };
        }
        break;
    }

    const { payload, question } = editDraft(saved.payload, command.fields, command.dateText, message.receivedAt, timezone);
    const edited = !isDeepStrictEqual(saved.payload, payload);
    const current = edited ? this.invalidate(saved, payload) : saved;
    if (question) return this.resume(current, timezone, question);
    if (!edited && current.status !== "COLLECTING") {
      return { type: "draft_clarification", reason: "draft_update" };
    }
    return this.evaluate(current, timezone);
  }

  resume(action: CreateAction, timezone: string, question?: string): Promise<ResponseContext> {
    if (!question) return this.evaluate(action, timezone);
    const clock = question === "clock_period" ? pendingClockPeriod(action.payload, timezone) : undefined;
    return Promise.resolve({ type: "draft_clarification", reason: question,
      ...(clock && { clockChoices: { times: clock.times, timezone } }) });
  }

  async present(action: CreateAction, timezone: string): Promise<ResponseContext> {
    const { status, version, id } = action;
    const { title, startTime, endTime, candidateSlots, durationMinutes } = action.payload;
    if (status === "AWAITING_CONFIRMATION" && title && startTime && endTime) {
      return { type: "draft_ready", title, range: { start: startTime, end: endTime }, actionId: id, version, timezone };
    }
    if (status === "AWAITING_SELECTION" && candidateSlots && durationMinutes) {
      return { type: "draft_slots", slots: candidateSlots, duration: durationMinutes, version, timezone };
    }
    return { type: "draft_clarification", reason: "resume_draft" };
  }

  async refreshAfterConflict(action: CreateAction, range: TimeRange, timezone: string): Promise<ResponseContext> {
    // Invalidate the displayed confirmation before the next asynchronous request.
    const current = this.invalidate(action, { ...action.payload });
    const search = action.payload.preferredTimeRange ?? windowFor(localDate(range.start, timezone), timezone, "conflict");
    if (!search) return { type: "confirmation_notice", reason: "conflict" };
    const response = await this.findSlots(current, search, minutesBetween(range), timezone, range);
    return response.type === "error" ? { type: "confirmation_notice", reason: "conflict" } : response;
  }

  private async selectSlot(
    action: CreateAction, command: CreateCommand, timezone: string, now: string,
  ): Promise<ResponseContext> {
    const { candidateSlots, durationMinutes, localDate: date } = action.payload;
    if (action.status !== "AWAITING_SELECTION" || !candidateSlots?.length || !durationMinutes || !date) {
      return notice("invalid_selection");
    }
    const { selectionText, startTime } = command.fields;
    const ordinal = selectionText && readOrdinal(selectionText);
    if (selectionText && (!ordinal || !candidateSlots[ordinal - 1])) {
      return notice("invalid_selection");
    }
    if (!selectionText && !startTime) return notice("invalid_selection");
    if (command.dateText) {
      const selectedDate = editDraft({}, {}, command.dateText, now, timezone).payload.localDate;
      if (selectedDate !== date) return notice("invalid_selection");
    }
    const slots = ordinal ? [candidateSlots[ordinal - 1]] : candidateSlots;
    const starts = startTime ? clockOptions(startTime, date, timezone, command.fields.dayPeriod) : [slots[0].start];
    const selections = starts.map((start) => ({ start, end: eventEnd(start, durationMinutes) }))
      .filter((range) => slots.some((slot) => contains(slot, range)));
    if (selections.length !== 1) return notice("invalid_selection");
    const [{ start, end }] = selections;
    const payload = { ...action.payload };
    assignTimes(payload, start, end, durationMinutes, timezone);
    return this.evaluate(this.invalidate(action, payload), timezone);
  }

  private invalidate(action: CreateAction, payload: CreateEventPayload): CreateAction {
    delete payload.candidateSlots;
    return this.save(action, payload, "COLLECTING");
  }

  private async evaluate(action: CreateAction, timezone: string): Promise<ResponseContext> {
    const payload = action.payload;
    const { title, startTime, endTime, durationMinutes, localDate: date, preferredTimeRange, timeHints } = payload;
    const requestedSearch = preferredTimeRange ?? payload.conflictSearchRange;
    if (payload.pendingClarification) {
      return { type: "draft_clarification", reason: "awaiting_resolution" };
    }
    const missing: string[] = [];
    if (!title) missing.push("行程名稱");
    if (!date) missing.push("日期");
    if (startTime || endTime) {
      if (!startTime || !endTime) missing.push(startTime ? "結束時間或時長" : "開始時間或時長");
    } else if (date || !timeHints) {
      if (!requestedSearch) missing.push("確切時間或偏好範圍");
      if (requestedSearch && !durationMinutes) missing.push("活動時長");
    }
    if (missing.length) return { type: "draft_missing", fields: missing,
      ...(startTime && { knownStart: { time: startTime, timezone } }) };

    if (startTime && endTime && title) {
      const range = { start: startTime, end: endTime };
      let busy: TimeRange[];
      try {
        busy = await this.calendar.checkConflict(range);
      } catch {
        return { type: "error", source: "calendar" };
      }
      if (!busy.length) {
        const current = this.save(action, payload, "AWAITING_CONFIRMATION");
        return { type: "draft_ready", title, range, actionId: current.id, version: current.version, timezone };
      }
      const search = preferredTimeRange ?? windowFor(localDate(startTime, timezone), timezone, "conflict");
      if (search && durationMinutes) return this.findSlots(action, search, durationMinutes, timezone, range);
      return { type: "draft_clarification", reason: "conflict_range" };
    }
    if (requestedSearch && durationMinutes) {
      return this.findSlots(action, requestedSearch, durationMinutes, timezone);
    }
    return { type: "draft_missing", fields: ["日期與時間"] };
  }

  private async findSlots(
    action: CreateAction, search: TimeRange, duration: number, timezone: string, conflict?: TimeRange,
  ): Promise<ResponseContext> {
    let availability: Awaited<ReturnType<CalendarService["findAvailableSlots"]>>;
    try {
      availability = await this.calendar.findAvailableSlots(search, duration);
    } catch {
      return { type: "error", source: "calendar" };
    }
    const { slots, busy } = availability;
    const payload = { ...action.payload };
    // When an exact request conflicts, carry the duration and preference into the alternative search.
    if (conflict) {
      delete payload.startTime;
      delete payload.endTime;
      if (!payload.preferredTimeRange) payload.conflictSearchRange = search;
    }
    if (!slots.length) {
      delete payload.candidateSlots;
      this.save(action, payload, "COLLECTING");
      return { type: "draft_no_slots", busy, search, duration, conflict, timezone };
    }
    payload.candidateSlots = slots;
    const saved = this.save(action, payload, "AWAITING_SELECTION");
    return { type: "draft_slots", slots, duration, conflict, version: saved.version, timezone };
  }

  private save(action: CreateAction, payload: CreateEventPayload, status: "COLLECTING" | "AWAITING_SELECTION" | "AWAITING_CONFIRMATION"): CreateAction {
    const saved = this.pending.update(action, { actionType: "create", payload }, status);
    if (saved.actionType !== "create") throw new Error("Unexpected draft type.");
    return saved;
  }
}

function notice(reason: Extract<CreateResponse, { type: "draft_notice" }>["reason"]): CreateResponse {
  return { type: "draft_notice", reason };
}

export function readVersion(text: string): number | undefined {
  const value = /^版本\s*(\d+)$/i.exec(text.normalize("NFKC").trim());
  const number = value && Number(value[1]);
  return number && Number.isSafeInteger(number) ? number : undefined;
}

export function readOrdinal(text: string): number | undefined {
  const value = /^(?:第\s*)?([\d一二兩三四五六七八九十]+)\s*(?:個|个|筆|笔|项|項|段|場|场)?$/.exec(text.normalize("NFKC").trim());
  const number = value && numeral(value[1]);
  return number && Number.isSafeInteger(number) ? number : undefined;
}
