import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { ButtonCommand, ConfirmationControls } from "../query/types";

const prefix = "calendar-create";

export function confirmationButtons({ actionId, version }: ConfirmationControls): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}:confirm:${actionId}:${version}`).setLabel("確認新增").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${prefix}:cancel:${actionId}:${version}`).setLabel("取消操作").setStyle(ButtonStyle.Secondary),
  );
}

export function readConfirmationButton(customId: string): Pick<ButtonCommand, "actionId" | "version" | "operation"> | undefined {
  const [tag, operation, actionId, versionText, extra] = customId.split(":");
  if (tag !== prefix || (operation !== "confirm" && operation !== "cancel") ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(actionId ?? "") ||
      !/^[1-9]\d*$/.test(versionText ?? "") || extra !== undefined) return undefined;
  const version = Number(versionText);
  return Number.isSafeInteger(version) ? { actionId, version, operation } : undefined;
}
