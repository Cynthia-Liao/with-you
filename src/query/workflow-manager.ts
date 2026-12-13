import { type CalendarService, validateTimeRange } from "../calendar/calendar-service";
import type { ParserOutput, ResponseContext } from "./types";

export class WorkflowManager {
  constructor(private readonly calendar: Pick<CalendarService, "listEvents">) {}

  async handleParsed(parsed: ParserOutput, timezone: string): Promise<ResponseContext> {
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
