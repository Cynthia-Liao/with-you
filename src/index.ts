import { startDiscordBot } from "./discord/client";
import type { HandleMessage } from "./query/message-handler";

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

  let handleMessage: HandleMessage | undefined;
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (apiKey && apiKey !== "your_gemini_api_key") {
    try {
      const { setupQueryHandler } = await import("./query/setup.js");
      handleMessage = await setupQueryHandler(apiKey);
    } catch {
      console.error("Cannot initialize Calendar query. Check the Gemini model settings and APP_TIMEZONE.");
      process.exitCode = 1;
      return;
    }
  }

  try {
    await startDiscordBot(token, allowedUserId, handleMessage);
  } catch {
    console.error("Discord login failed. Check the bot token, Message Content Intent, and connection.");
    process.exitCode = 1;
  }
}

void main();
