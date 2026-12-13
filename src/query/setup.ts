import { CalendarService } from "../calendar/calendar-service";
import { readCalendarConfig } from "../calendar/config";
import { createGoogleCalendarClient } from "../calendar/google-calendar-client";
import { LlmClient } from "../llm/client";
import { LlmParser } from "../llm/parser";
import { ResponseGenerator } from "../llm/response-generator";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import type { PendingActionWorkflow } from "../pending/workflow";
import { ConfirmationWorkflow } from "./confirmation-workflow";
import { CreateEventWorkflow } from "./create-workflow";
import { createInteractionHandler, createMessageHandler, type HandleMessage } from "./message-handler";
import { WorkflowManager } from "./workflow-manager";

export async function setupQueryHandler(
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HandleMessage> {
  const { handleMessage } = await setupCalendarHandlers(apiKey, env);
  if (!handleMessage) throw new Error("Gemini is required for natural language queries.");
  return handleMessage;
}

interface PendingDependencies {
  repository: PendingActionRepository;
  workflow: PendingActionWorkflow;
  allowedUserId: string;
}

export async function setupCalendarHandlers(apiKey: string | undefined, env: NodeJS.ProcessEnv, pending?: PendingDependencies) {
  const parserModel = env.GEMINI_PARSER_MODEL?.trim();
  const generatorModel = env.GEMINI_GENERATOR_MODEL?.trim();
  if (apiKey && (!parserModel || !generatorModel)) {
    throw new Error("Set both GEMINI_PARSER_MODEL and GEMINI_GENERATOR_MODEL.");
  }
  const timezone = env.APP_TIMEZONE?.trim() || "Asia/Taipei";
  new Intl.DateTimeFormat("en", { timeZone: timezone });

  let client: LlmClient | undefined;
  if (apiKey) {
    const { GoogleGenAI } = await import("@google/genai");
    client = new LlmClient(new GoogleGenAI({ apiKey, vertexai: false }).models);
  }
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
  const drafts = pending && new CreateEventWorkflow(calendarOperations, pending.workflow);
  const confirmation = pending && drafts &&
    new ConfirmationWorkflow(pending.allowedUserId, pending.repository, pending.workflow, getCalendar, drafts);
  const workflow = new WorkflowManager(calendarOperations, drafts, confirmation);
  const generator = new ResponseGenerator(client, generatorModel);
  return {
    handleMessage: client && parserModel
      ? createMessageHandler(timezone, new LlmParser(client, parserModel), workflow, generator, pending?.repository)
      : undefined,
    handleInteraction: createInteractionHandler(timezone, workflow, generator),
    async recover() { await confirmation?.recover(); },
  };
}

async function setupCalendar(env: NodeJS.ProcessEnv): Promise<CalendarService> {
  const config = readCalendarConfig(env);
  return new CalendarService(await createGoogleCalendarClient(config), config.calendarId);
}
