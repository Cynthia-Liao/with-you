import { ActionRowBuilder, ChannelType, type ButtonBuilder, type Client, type TextChannel } from "discord.js";
import type { ConfirmationControls } from "../query/types";
import { confirmationButtons } from "./confirmation-buttons";

export type ChannelNotifier = (channelId: string, content: string, nonce?: string, controls?: ConfirmationControls) => Promise<void>;

export class ChannelNotificationError extends Error {
  constructor(readonly code: "CHANNEL_UNAVAILABLE" | "CHANNEL_FORBIDDEN" | "DISCORD_SEND_FAILED" | "DISCORD_DELIVERY_UNKNOWN") {
    super(`Discord channel notification: ${code}.`);
  }
}

export function createChannelNotifier(client: Pick<Client, "channels">): ChannelNotifier {
  return async (channelId, content, nonce, controls) => {
    try {
      const channel = await client.channels.fetch(channelId);
      if (channel?.type !== ChannelType.GuildText) throw new ChannelNotificationError("CHANNEL_UNAVAILABLE");
      if (nonce) {
        await channel.send({ content, allowedMentions: { parse: [] }, nonce, enforceNonce: true });
      } else {
        await sendToChannel(channel, content, controls);
      }
    } catch (error) {
      if (error instanceof ChannelNotificationError) throw error;
      const status = (error as { status?: number })?.status;
      if (status === 404) throw new ChannelNotificationError("CHANNEL_UNAVAILABLE");
      if (status === 403) throw new ChannelNotificationError("CHANNEL_FORBIDDEN");
      if (status && status >= 400 && status < 500 && status !== 408) {
        throw new ChannelNotificationError("DISCORD_SEND_FAILED");
      }
      throw new ChannelNotificationError("DISCORD_DELIVERY_UNKNOWN");
    }
  };
}

type NotificationControls = ConfirmationControls | ActionRowBuilder<ButtonBuilder>;

export async function sendToChannel(channel: TextChannel, content: string, controls?: NotificationControls): Promise<void> {
  for (const part of buildNotification(content, controls)) {
    await channel.send(part);
  }
}

export function* buildNotification(content: string, controls?: NotificationControls) {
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
  const row = controls instanceof ActionRowBuilder ? controls : controls && confirmationButtons(controls);
  yield { content, allowedMentions: { parse: [] }, ...(row && { components: [row] }) };
}
