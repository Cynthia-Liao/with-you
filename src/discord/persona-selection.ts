import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { personaDefinitions } from "../persona/definitions";
import { PersonaPreferenceStorageError, type PersonaPreferenceService } from "../persona/preference-service";

const commandSyntax = /^!persona(?:\s+(\S+))?$/i;
const invalidSelection = "無法辨識這個人格選項。請輸入 `!persona` 查看可用模式。";

export function readPersonaButton(customId: string, userId: string): string | undefined {
  const [tag, ownerId, personaId, extra] = customId.split(":");
  if (tag === "persona" && ownerId === userId && personaId && extra === undefined) return personaId;
}

export function updatePersona(preferences: PersonaPreferenceService, userId: string, value: string): string {
  try {
    const personaId = preferences.setPersona(userId, value);
    return personaId === undefined ? invalidSelection : `已切換為${personaDefinitions[personaId].displayName}。`;
  } catch (error) {
    if (!(error instanceof PersonaPreferenceStorageError)) throw error;
    console.error(error.message);
    return "這次無法儲存人格設定，請稍後再試。";
  }
}

export function handlePersonaCommand(preferences: PersonaPreferenceService, userId: string, input: string):
  { content: string; buttons?: ActionRowBuilder<ButtonBuilder> } | undefined {
  const text = input.trim();
  if (!text.toLowerCase().startsWith("!persona")) return undefined;
  const match = commandSyntax.exec(text);
  if (!match) return { content: invalidSelection };
  if (match[1] !== undefined) return { content: updatePersona(preferences, userId, match[1]) };

  try {
    const current = preferences.getCurrentPersonaId(userId);
    const options = preferences.listOptions();
    const content = [
      `目前的人格為**${personaDefinitions[current].displayName}**。`,
      ...options.map(({ displayName, description }) => `- ${displayName}｜${description}`),
    ].join("\n");
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      options.map(({ id, displayName }) => new ButtonBuilder()
        .setCustomId(`persona:${userId}:${id}`)
        .setLabel(displayName)
        .setStyle(id === current ? ButtonStyle.Primary : ButtonStyle.Secondary)),
    );
    return { content, buttons };
  } catch (error) {
    if (!(error instanceof PersonaPreferenceStorageError)) throw error;
    console.error(error.message);
    return { content: "這次無法讀取人格設定，請稍後再試。" };
  }
}
