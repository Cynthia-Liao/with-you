import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { ButtonCommand, ConfirmationControls } from "../query/types";

const controls = {
  create: { confirm: "確認新增", cancel: "取消操作" },
  delete: { confirm: "確認刪除", cancel: "取消操作" },
  switch: { keep: "繼續原操作", switch: "取消原操作並切換" },
};

export function confirmationButtons({ actionId, version, kind = "create" }: ConfirmationControls): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    Object.entries(controls[kind]).map(([operation, label]) => new ButtonBuilder()
      .setCustomId(`calendar-${kind}:${operation}:${actionId}:${version}`).setLabel(label)
      .setStyle(operation === "switch" || (kind === "delete" && operation === "confirm") ? ButtonStyle.Danger :
        operation === "confirm" ? ButtonStyle.Success : ButtonStyle.Secondary)),
  );
}

export function readConfirmationButton(customId: string): Pick<ButtonCommand, "kind" | "actionId" | "version" | "operation"> | undefined {
  const [tag, operation, actionId, versionText, extra] = customId.split(":");
  const kind = tag === "calendar-create" ? "create" : tag === "calendar-delete" ? "delete" : tag === "calendar-switch" ? "switch" : undefined;
  if (!kind || !Object.hasOwn(controls[kind], operation) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(actionId ?? "") ||
      !/^[1-9]\d*$/.test(versionText ?? "") || extra !== undefined) return undefined;
  const version = Number(versionText);
  return Number.isSafeInteger(version)
    ? { actionId, version, operation: operation as ButtonCommand["operation"], ...(kind !== "create" && { kind }) }
    : undefined;
}
