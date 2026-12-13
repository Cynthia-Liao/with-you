import { ChannelType, Client, Events, GatewayIntentBits } from "discord.js";
import { sendToChannel } from "./notification-service";

export function registerMessageListener(client: Client, allowedUserId: string): void {
  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || message.author.id !== allowedUserId) {
      return;
    }

    if (message.content !== "!smoke" || message.channel.type !== ChannelType.GuildText) {
      return;
    }

    try {
      await sendToChannel(message.channel, "Discord smoke test OK");
    } catch {
      console.error("Discord smoke test reply failed. Check the bot's channel permissions and connection.");
    }
  });
}

export async function startDiscordBot(token: string, allowedUserId: string): Promise<void> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  registerMessageListener(client, allowedUserId);
  client.once(Events.ClientReady, () => console.log("Discord bot is ready."));
  client.on(Events.Error, () => console.error("Discord client error. Check the connection."));

  await client.login(token);
}
