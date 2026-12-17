import { CalendarService } from "../calendar/calendar-service";
import { readCalendarConfig } from "../calendar/config";
import { createGoogleCalendarClient } from "../calendar/google-calendar-client";
import type { ChannelNotifier } from "../discord/notification-service";
import { LlmClient } from "../llm/client";
import { LlmParser } from "../llm/parser";
import { ResponseGenerator } from "../llm/response-generator";
import type { PersonaPreferenceService } from "../persona/preference-service";
import { Scheduler } from "../reminder/scheduler";
import { ReminderService } from "../reminder/service";
import { ReminderSync } from "../reminder/sync";
import { readReminderSyncPolicy } from "../reminder/sync-policy";
import { startReminderSynchronization } from "../reminder/sync-schedule";
import type { PendingActionRepository } from "../storage/pending-action-repository";
import type { ReminderRepository } from "../storage/reminder-repository";
import type { PendingActionWorkflow } from "../pending/workflow";
import { ActionSwitchWorkflow } from "./action-switch-workflow";
import { DeleteEventWorkflow } from "./delete-workflow";
import { ConfirmationWorkflow } from "./confirmation-workflow";
import { CreateEventWorkflow } from "./create-workflow";
import { controlsFor, createInteractionHandler, createMessageHandler, type HandleInteraction, type HandleMessage } from "./message-handler";
import type { ConfirmationControls } from "./types";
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
  reminderRepository?: ReminderRepository;
  personaPreferences?: Pick<PersonaPreferenceService, "getCurrentPersonaId">;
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
  const validateResponseContent = env.RESPONSE_CONTENT_VALIDATION?.trim().toLowerCase() === "true";
  const generator = new ResponseGenerator(client, generatorModel, pending?.personaPreferences, validateResponseContent);
  const reminderRepository = pending?.reminderRepository;
  const scheduler = reminderRepository && new Scheduler();
  const syncPolicy = scheduler && readReminderSyncPolicy(env, timezone);
  let synchronization: ReturnType<typeof startReminderSynchronization> | undefined;
  let notifyChannel: ChannelNotifier | undefined;
  const reminderSync = reminderRepository && scheduler && new ReminderSync(reminderRepository, scheduler,
    new ReminderService(reminderRepository, async (calendarId, eventId) => {
      const current = await getCalendar();
      if (current.calendarId !== calendarId) throw new Error("Reminder calendar unavailable.");
      return current.getEvent(eventId, true);
    }, { generate: (context, audience) => generator.generate(context, { ...audience, userId: pending.allowedUserId }) }, async (channelId, content, nonce) => {
      if (!notifyChannel) throw new Error("Reminder notification unavailable.");
      await notifyChannel(channelId, content, nonce);
    }, timezone));
  const drafts = pending && new CreateEventWorkflow(calendarOperations, pending.workflow);
  const deletes = pending && new DeleteEventWorkflow(getCalendar, pending.workflow, pending.repository, reminderSync);
  const switching = pending && drafts && deletes &&
    new ActionSwitchWorkflow(pending.allowedUserId, pending.workflow, drafts, deletes);
  const confirmation = pending && drafts &&
    new ConfirmationWorkflow(pending.allowedUserId, pending.repository, pending.workflow, getCalendar, drafts, reminderSync, deletes);
  // V1 accepts only one Discord user and one active action. Keep that user's latest delivered controls.
  let presented: { controls: ConfirmationControls; at: number } | undefined;
  const delivered = (controls?: ConfirmationControls) => {
    if (controls) presented = { controls, at: Date.now() };
  };
  const workflow = new WorkflowManager(calendarOperations, drafts, confirmation, deletes, switching, (action, receivedAt) =>
    !!presented && action.id === presented.controls.actionId && action.version === presented.controls.version &&
    Date.parse(receivedAt) >= presented.at);
  const recoverOperations = () => confirmation?.recover(timezone, async (action, context) => {
    if (!notifyChannel) return;
    const controls = controlsFor(context);
    await notifyChannel(action.channelId, await generator.generate(context, { userId: action.userId }), undefined, controls);
    delivered(controls);
  });
  const handleMessage = client && parserModel
    ? createMessageHandler(timezone, new LlmParser(client, parserModel), workflow, generator, pending?.repository)
    : undefined;
  const handleInteraction = createInteractionHandler(timezone, workflow, generator);
  const trackReply = (notify: Parameters<HandleMessage>[1]): Parameters<HandleMessage>[1] => async (content, controls) => {
    await notify(content, controls);
    delivered(controls);
  };
  const messageWithDelivery: HandleMessage | undefined = handleMessage &&
    ((message, notify) => handleMessage(message, trackReply(notify)));
  const interactionWithDelivery: HandleInteraction = (command, notify) => handleInteraction(command, trackReply(notify));
  return {
    handleMessage: messageWithDelivery,
    handleInteraction: interactionWithDelivery,
    responseGenerator: generator,
    connectReminders(notify: ChannelNotifier) { notifyChannel = notify; },
    async closeReminders() {
      synchronization?.stop();
      await scheduler?.close();
    },
    async recover() {
      if (!scheduler || !reminderSync || !syncPolicy) {
        await recoverOperations();
        return;
      }
      synchronization ??= startReminderSynchronization(scheduler, syncPolicy, async (range, startup) => {
        if (startup) await recoverOperations();
        return reminderSync.syncRange(await getCalendar(), range);
      });
      await synchronization.ready;
    },
  };
}

async function setupCalendar(env: NodeJS.ProcessEnv): Promise<CalendarService> {
  const config = readCalendarConfig(env);
  return new CalendarService(await createGoogleCalendarClient(config), config.calendarId);
}
