import { ChannelType, Client, Events, GatewayIntentBits } from "discord.js";
import type { HandleInteraction, HandleMessage } from "../query/message-handler";
import { readConfirmationButton } from "./confirmation-buttons";
import { buildNotification, createChannelNotifier, sendToChannel, type ChannelNotifier } from "./notification-service";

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
        }, (content, controls) => sendToChannel(channel, content, controls));
      }
    } catch {
      console.error("Discord reply failed. Check the bot's channel permissions and connection.");
    }
  });
}

export function registerInteractionListener(client: Client, allowedUserId: string, handleInteraction: HandleInteraction): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isButton() || interaction.user.bot || interaction.user.id !== allowedUserId ||
        interaction.channel?.type !== ChannelType.GuildText) return;
    const button = readConfirmationButton(interaction.customId);
    if (!button) return;

    try {
      await interaction.deferReply();
      await handleInteraction({ ...button, kind: button.kind ?? "create", userId: interaction.user.id, channelId: interaction.channelId },
        async (content, controls) => {
          const [first, ...remaining] = buildNotification(content, controls);
          await interaction.editReply(first);
          for (const part of remaining) await interaction.followUp(part);
        });
    } catch {
      console.error("Discord Calendar confirmation interaction failed.");
      if (interaction.deferred) {
        await interaction.editReply("這次無法回覆操作結果，請先查詢行事曆或等候查證。").catch(() => {});
      }
    }
  });
}

export async function startDiscordBot(
  token: string,
  allowedUserId: string,
  handleMessage?: HandleMessage,
  onReady?: (notify: ChannelNotifier) => void,
  handleInteraction?: HandleInteraction,
): Promise<() => Promise<void>> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  registerMessageListener(client, allowedUserId, handleMessage);
  if (handleInteraction) registerInteractionListener(client, allowedUserId, handleInteraction);
  client.once(Events.ClientReady, () => {
    console.log("Discord bot is ready.");
    onReady?.(createChannelNotifier(client));
  });
  client.on(Events.Error, () => console.error("Discord client error. Check the connection."));

  await client.login(token);
  return () => client.destroy();
}
