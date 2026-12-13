import { type CalendarService, validateTimeRange } from "../calendar/calendar-service";
import type { CreateEventWorkflow, DraftTurn } from "./create-workflow";
import type { ConfirmationWorkflow } from "./confirmation-workflow";
import { explicitConfirmation } from "./create-input";
import type { ButtonCommand, ParserOutput, ResponseContext } from "./types";

export class WorkflowManager {
  constructor(
    private readonly calendar: Pick<CalendarService, "listEvents">,
    private readonly createWorkflow?: Pick<CreateEventWorkflow, "handle">,
    private readonly confirmation?: Pick<ConfirmationWorkflow, "handle">,
  ) {}

  async handleParsed(parsed: ParserOutput, timezone: string, turn?: DraftTurn): Promise<ResponseContext> {
    if ("relationship" in parsed) {
      if (parsed.intent === "confirm_draft" && this.confirmation && turn) {
        const explicit = explicitConfirmation(turn.message.text);
        const active = turn.active;
        if (!active || !explicit || (explicit.version !== undefined && explicit.version !== active.version) ||
            parsed.dateText || Object.keys(parsed.fields).some((field) => field !== "versionText")) {
          return { type: "confirmation_notice", reason: "invalid" };
        }
        return this.handleButton({
          actionId: active.id, version: active.version,
          userId: turn.message.userId, channelId: turn.message.channelId, operation: "confirm",
        }, timezone);
      }
      return this.createWorkflow && turn ? this.createWorkflow.handle(parsed, timezone, turn) : { type: "unsupported" };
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

  async handleButton(command: ButtonCommand, timezone: string): Promise<ResponseContext> {
    return this.confirmation?.handle(command, timezone) ?? { type: "confirmation_notice", reason: "invalid" };
  }
}
