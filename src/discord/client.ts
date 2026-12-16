import { ChannelType, Client, Events, GatewayIntentBits } from "discord.js";
import type { HandleInteraction, HandleMessage } from "../query/message-handler";
import { readConfirmationButton } from "./confirmation-buttons";
import { buildNotification, createChannelNotifier, sendToChannel, type ChannelNotifier } from "./notification-service";

type RunRequest = (request: () => Promise<void>) => Promise<void>;
const runImmediately: RunRequest = (request) => request();

export function registerMessageListener(client: Client, allowedUserId: string, handleMessage?: HandleMessage,
  run = runImmediately): void {
  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || message.author.id !== allowedUserId) {
      return;
    }

    const channel = message.channel;
    if (channel.type !== ChannelType.GuildText || !message.content.trim()) {
      return;
    }

    return run(async () => {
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
  });
}

export function registerInteractionListener(client: Client, allowedUserId: string, handleInteraction: HandleInteraction,
  run = runImmediately): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isButton() || interaction.user.bot || interaction.user.id !== allowedUserId ||
        interaction.channel?.type !== ChannelType.GuildText) return;
    const button = readConfirmationButton(interaction.customId);
    if (!button) return;

    return run(async () => {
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
  });
}

export async function startDiscordBot(
  token: string,
  allowedUserId: string,
  handleMessage?: HandleMessage,
  onReady?: (notify: ChannelNotifier) => void,
  handleInteraction?: HandleInteraction,
): Promise<{ stopAccepting: () => Promise<void>; disconnect: () => Promise<void> }> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    // A transport error or 5xx can arrive after Discord accepted a message.
    rest: { retries: 0 },
  });

  const running = new Set<Promise<void>>();
  let accepting = true;
  const run: RunRequest = async (request) => {
    if (!accepting) return;
    const work = request();
    running.add(work);
    try {
      await work;
    } finally {
      running.delete(work);
    }
  };

  registerMessageListener(client, allowedUserId, handleMessage, run);
  if (handleInteraction) registerInteractionListener(client, allowedUserId, handleInteraction, run);
  client.once(Events.ClientReady, () => {
    if (!accepting) return;
    console.log("Discord bot is ready.");
    onReady?.(createChannelNotifier(client));
  });
  client.on(Events.Error, () => console.error("Discord client error. Check the connection."));

  try {
    await client.login(token);
  } catch (error) {
    accepting = false;
    await Promise.allSettled(running);
    await client.destroy().catch(() => {});
    throw error;
  }
  return {
    async stopAccepting() {
      accepting = false;
      await Promise.allSettled(running);
    },
    disconnect: () => client.destroy(),
  };
}
