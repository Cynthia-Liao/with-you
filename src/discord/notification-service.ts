import { ChannelType, type Client, type TextChannel } from "discord.js";
import type { ConfirmationControls } from "../query/types";
import { confirmationButtons } from "./confirmation-buttons";

export type ChannelNotifier = (channelId: string, content: string) => Promise<void>;

export function createChannelNotifier(client: Pick<Client, "channels">): ChannelNotifier {
  return async (channelId, content) => {
    const channel = await client.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildText) {
      throw new Error("Discord notification requires an accessible text channel.");
    }
    await sendToChannel(channel, content);
  };
}

export async function sendToChannel(channel: TextChannel, content: string, controls?: ConfirmationControls): Promise<void> {
  for (const part of buildNotification(content, controls)) {
    await channel.send(part);
  }
}

export function* buildNotification(content: string, controls?: ConfirmationControls) {
  const maxLength = 2_000;
  while (content.length > maxLength) {
    const newline = content.lastIndexOf("\n", maxLength - 1);
    let end = newline > 0 ? newline + 1 : maxLength;
    const last = content.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      end--;
    }
    yield { content: content.slice(0, end), allowedMentions: { parse: [] } };
    content = content.slice(end);
  }
  yield { content, allowedMentions: { parse: [] }, ...(controls && { components: [confirmationButtons(controls)] }) };
}
