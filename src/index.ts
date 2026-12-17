import { startDiscordBot } from "./discord/client";
import { startPendingExpiration } from "./pending/expiration";
import { PendingActionWorkflow } from "./pending/workflow";
import { PersonaPreferenceService } from "./persona/preference-service";
import { DatabaseClient, defaultDatabasePath } from "./storage/database-client";
import { PendingActionRepository } from "./storage/pending-action-repository";
import { PersonaPreferenceRepository } from "./storage/persona-preference-repository";
import { ReminderRepository } from "./storage/reminder-repository";

async function main(): Promise<void> {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  const allowedUserId = process.env.ALLOWED_DISCORD_USER_ID?.trim();

  if (!token || token === "your_discord_bot_token") {
    console.error("Set DISCORD_BOT_TOKEN before starting the bot.");
    process.exitCode = 1;
    return;
  }

  if (!allowedUserId || !/^\d+$/.test(allowedUserId)) {
    console.error("Set ALLOWED_DISCORD_USER_ID to a numeric Discord user ID.");
    process.exitCode = 1;
    return;
  }

  let database: DatabaseClient;
  try {
    database = new DatabaseClient(process.env.SQLITE_DATABASE_PATH?.trim() || defaultDatabasePath);
  } catch {
    console.error("Cannot initialize SQLite storage. Check SQLITE_DATABASE_PATH and file permissions.");
    process.exitCode = 1;
    return;
  }
  const pending = new PendingActionRepository(database);
  const pendingWorkflow = new PendingActionWorkflow(pending);
  const personaPreferences = new PersonaPreferenceService(new PersonaPreferenceRepository(database));
  const configuredKey = process.env.GEMINI_API_KEY?.trim();
  const apiKey = configuredKey === "your_gemini_api_key" ? undefined : configuredKey || undefined;
  let handlers;
  try {
    const { setupCalendarHandlers } = await import("./query/setup.js");
    handlers = await setupCalendarHandlers(apiKey, process.env, {
      repository: pending, workflow: pendingWorkflow, allowedUserId, reminderRepository: new ReminderRepository(database),
      personaPreferences,
    });
  } catch {
    database.close();
    console.error("Cannot initialize Calendar workflow. Check Gemini, APP_TIMEZONE, and REMINDER_SYNC settings.");
    process.exitCode = 1;
    return;
  }

  let stopExpiration: (() => Promise<void>) | undefined;
  let recovery: Promise<void> | undefined;
  try {
    const discord = await startDiscordBot(token, allowedUserId, handlers.handleMessage, (notify) => {
      handlers.connectReminders(notify);
      stopExpiration = startPendingExpiration(pendingWorkflow, notify, handlers.responseGenerator);
      recovery = handlers.recover().catch(() => console.error("Calendar write recovery failed."));
    }, handlers.handleInteraction, personaPreferences);
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await Promise.allSettled([discord.stopAccepting(), stopExpiration?.(), recovery]);
        await handlers.closeReminders();
      } catch {
        console.error("Reminder shutdown failed.");
      } finally {
        await discord.disconnect().catch(() => console.error("Discord disconnect failed."));
        database.close();
        process.removeListener("SIGINT", shutdown);
        process.removeListener("SIGTERM", shutdown);
      }
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch {
    await Promise.allSettled([handlers.closeReminders(), stopExpiration?.(), recovery]);
    database.close();
    console.error("Discord login failed. Check the bot token, Message Content Intent, and connection.");
    process.exitCode = 1;
  }
}

void main();
