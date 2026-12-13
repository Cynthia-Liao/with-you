import type { TextChannel } from "discord.js";

export async function sendToChannel(channel: TextChannel, content: string): Promise<void> {
  await channel.send(content);
}
