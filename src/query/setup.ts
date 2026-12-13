import { CalendarService } from "../calendar/calendar-service";
import { readCalendarConfig } from "../calendar/config";
import { createGoogleCalendarClient } from "../calendar/google-calendar-client";
import { LlmClient } from "../llm/client";
import { LlmParser } from "../llm/parser";
import { ResponseGenerator } from "../llm/response-generator";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import type { PendingActionWorkflow } from "../pending/workflow";
import { CreateEventWorkflow } from "./create-workflow";
import { createMessageHandler, type HandleMessage } from "./message-handler";
import { WorkflowManager } from "./workflow-manager";

export async function setupQueryHandler(
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
  pending?: Pick<PendingActionRepository, "findActive">,
  pendingWorkflow?: PendingActionWorkflow,
): Promise<HandleMessage> {
  const parserModel = env.GEMINI_PARSER_MODEL?.trim();
  const generatorModel = env.GEMINI_GENERATOR_MODEL?.trim();
  if (!parserModel || !generatorModel) {
    throw new Error("Set both GEMINI_PARSER_MODEL and GEMINI_GENERATOR_MODEL.");
  }
  const timezone = env.APP_TIMEZONE?.trim() || "Asia/Taipei";
  new Intl.DateTimeFormat("en", { timeZone: timezone });

  const { GoogleGenAI } = await import("@google/genai");
  const client = new LlmClient(new GoogleGenAI({ apiKey, vertexai: false }).models);
  let calendar: Promise<CalendarService> | undefined;
  async function getCalendar(): Promise<CalendarService> {
    const loading = calendar ??= setupCalendar(env);
    try {
      return await loading;
    } catch (error) {
      if (calendar === loading) {
        calendar = undefined;
      }
      throw error;
    }
  }
  const calendarOperations: Pick<CalendarService, "listEvents" | "checkConflict" | "findAvailableSlots"> = {
    async listEvents(range) { return (await getCalendar()).listEvents(range); },
    async checkConflict(range) { return (await getCalendar()).checkConflict(range); },
    async findAvailableSlots(range, duration) { return (await getCalendar()).findAvailableSlots(range, duration); },
  };
  const workflow = new WorkflowManager(calendarOperations,
    pendingWorkflow ? new CreateEventWorkflow(calendarOperations, pendingWorkflow) : undefined);
  return createMessageHandler(timezone, new LlmParser(client, parserModel), workflow, new ResponseGenerator(client, generatorModel), pending);
}

async function setupCalendar(env: NodeJS.ProcessEnv): Promise<CalendarService> {
  const config = readCalendarConfig(env);
  return new CalendarService(await createGoogleCalendarClient(config), config.calendarId);
}
