import { type CalendarService, validateTimeRange } from "../calendar/calendar-service";
import type { CreateEventWorkflow, DraftTurn } from "./create-workflow";
import type { ParserOutput, ResponseContext } from "./types";

export class WorkflowManager {
  constructor(
    private readonly calendar: Pick<CalendarService, "listEvents">,
    private readonly createWorkflow?: Pick<CreateEventWorkflow, "handle">,
  ) {}

  async handleParsed(parsed: ParserOutput, timezone: string, turn?: DraftTurn): Promise<ResponseContext> {
    if ("relationship" in parsed) {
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
}
