import type { TextChannel } from "discord.js";

export async function sendToChannel(channel: TextChannel, content: string): Promise<void> {
  const maxLength = 2_000;
  while (content.length > maxLength) {
    const newline = content.lastIndexOf("\n", maxLength - 1);
    let end = newline > 0 ? newline + 1 : maxLength;
    const last = content.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      end--;
    }
    await channel.send({ content: content.slice(0, end), allowedMentions: { parse: [] } });
    content = content.slice(end);
  }
  await channel.send({ content, allowedMentions: { parse: [] } });
}
