import type { CreateTimeHints } from "../pending/types";

export const createIntents = [
  "create_event", "update_draft", "select_slot", "resolve_ambiguity",
  "cancel_draft", "confirm_draft", "new_operation",
] as const;

export type CreateIntent = typeof createIntents[number];
export type DraftFields = CreateTimeHints & {
  title?: string;
  durationText?: string;
  shiftText?: string;
  shiftDirection?: "later" | "earlier";
  selectionText?: string;
  versionText?: string;
  resolution?: "keep_duration" | "keep_end" | "keep_start";
};

const stringFields = ["title", "startTime", "endTime", "preferredStart", "preferredEnd",
  "durationText", "shiftText", "selectionText", "versionText"] as const;
const enumFields = {
  dayPeriod: ["上午", "下午"],
  shiftDirection: ["later", "earlier"],
  resolution: ["keep_duration", "keep_end", "keep_start"],
};

export const draftFieldsSchema = {
  type: "object",
  properties: {
    ...Object.fromEntries(stringFields.map((field) => [field, { type: "string" }])),
    ...Object.fromEntries(Object.entries(enumFields).map(([field, values]) => [field, { type: "string", enum: values }])),
  },
  additionalProperties: false,
};

export function validateDraftFields(value: unknown, message: string): DraftFields {
  if (value === undefined) {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Calendar draft output.");
  }
  for (const [key, field] of Object.entries(value)) {
    if (typeof field !== "string" || !field.trim()) {
      throw new Error("Invalid Calendar draft field.");
    }
    if (stringFields.some((name) => name === key) || key === "dayPeriod") {
      if (!message.includes(field) || (key === "dayPeriod" && !enumFields.dayPeriod.includes(field))) {
        throw new Error("Calendar draft field lacks original text.");
      }
    } else if (!Object.hasOwn(enumFields, key) ||
        !enumFields[key as keyof typeof enumFields].includes(field)) {
      throw new Error("Unknown Calendar draft field.");
    }
  }
  const fields = value as DraftFields;
  if (fields.shiftDirection === "later" && !/(?:往後|延後|推遲|向後)/.test(message) ||
      fields.shiftDirection === "earlier" && !/(?:提早|提前|往前|向前)/.test(message) ||
      fields.resolution === "keep_duration" && !/(?:時長|時間長度|維持原長|一樣久|照原長)/.test(message) ||
      fields.resolution === "keep_end" && !/(?:結束|到原本)/.test(message) ||
      fields.resolution === "keep_start" && !/(?:開始|起點)/.test(message)) {
    throw new Error("Calendar draft directive lacks original text.");
  }
  return fields;
}
