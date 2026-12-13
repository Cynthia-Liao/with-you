import { CalendarService } from "../calendar/calendar-service";
import { readCalendarConfig } from "../calendar/config";
import { createGoogleCalendarClient } from "../calendar/google-calendar-client";
import { LlmClient } from "../llm/client";
import { LlmParser } from "../llm/parser";
import { ResponseGenerator } from "../llm/response-generator";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import { createMessageHandler, type HandleMessage } from "./message-handler";
import { WorkflowManager } from "./workflow-manager";

export async function setupQueryHandler(
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
  pending?: Pick<PendingActionRepository, "findActive">,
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
  const workflow = new WorkflowManager({
    async listEvents(range) {
      const loading = calendar ??= setupCalendar(env);
      let service: CalendarService;
      try {
        service = await loading;
      } catch (error) {
        if (calendar === loading) {
          calendar = undefined;
        }
        throw error;
      }
      return service.listEvents(range);
    },
  });
  return createMessageHandler(timezone, new LlmParser(client, parserModel), workflow, new ResponseGenerator(client, generatorModel), pending);
}

async function setupCalendar(env: NodeJS.ProcessEnv): Promise<CalendarService> {
  const config = readCalendarConfig(env);
  return new CalendarService(await createGoogleCalendarClient(config), config.calendarId);
}
