import { ChannelType, Client, Events, GatewayIntentBits } from "discord.js";
import type { HandleMessage } from "../query/message-handler";
import { createChannelNotifier, sendToChannel, type ChannelNotifier } from "./notification-service";

export function registerMessageListener(client: Client, allowedUserId: string, handleMessage?: HandleMessage): void {
  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || message.author.id !== allowedUserId) {
      return;
    }

    const channel = message.channel;
    if (channel.type !== ChannelType.GuildText || !message.content.trim()) {
      return;
    }

    try {
      if (message.content === "!smoke") {
        await sendToChannel(channel, "Discord smoke test OK");
      } else if (handleMessage) {
        await handleMessage({
          userId: message.author.id,
          channelId: message.channelId,
          messageId: message.id,
          text: message.content,
          receivedAt: message.createdAt.toISOString(),
        }, (content) => sendToChannel(channel, content));
      }
    } catch {
      console.error("Discord reply failed. Check the bot's channel permissions and connection.");
    }
  });
}

export async function startDiscordBot(
  token: string,
  allowedUserId: string,
  handleMessage?: HandleMessage,
  onReady?: (notify: ChannelNotifier) => void,
): Promise<() => Promise<void>> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  registerMessageListener(client, allowedUserId, handleMessage);
  client.once(Events.ClientReady, () => {
    console.log("Discord bot is ready.");
    onReady?.(createChannelNotifier(client));
  });
  client.on(Events.Error, () => console.error("Discord client error. Check the connection."));

  await client.login(token);
  return () => client.destroy();
}
