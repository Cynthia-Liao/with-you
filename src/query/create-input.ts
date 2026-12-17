import { clockPeriodAliases, normalizeClockPeriod, parseDuration } from "../calendar/scheduling-policy";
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
  dayPeriod: clockPeriodAliases,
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
      const literal = message.includes(field);
      const groundedTitle = key === "title" && !literal && titleWithoutDuration(field, message,
        "durationText" in value ? value.durationText : undefined);
      if ((!literal && !groundedTitle) || (key === "dayPeriod" && !enumFields.dayPeriod.includes(field))) {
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
  if (!fields.dayPeriod) return fields;
  return { ...fields, dayPeriod: normalizeClockPeriod(fields.dayPeriod) };
}

export function preserveDraftClockPeriod(fields: DraftFields, rawDate: string, message: string): DraftFields {
  const period = rawDate.trim();
  if (fields.dayPeriod || !clockPeriodAliases.includes(period)) return fields;
  const field = fields.startTime ? "startTime" : "endTime";
  const clock = fields[field];
  if (!clock || (fields.startTime && fields.endTime)) return fields;

  // Keep a misplaced period only when the original message contains the complete clock phrase.
  for (const { 0: prefix, index } of message.matchAll(new RegExp(`${period}\\s*`, "g"))) {
    const start = index + prefix.length;
    if (message.startsWith(clock, start) && !/^[半分\d零〇一二兩三四五六七八九十:：.]/.test(message.slice(start + clock.length))) {
      return { ...fields, [field]: prefix + clock };
    }
  }
  return fields;
}

function titleWithoutDuration(title: string, message: string, duration: unknown): boolean {
  if (typeof duration !== "string" || parseDuration(duration) === undefined) return false;
  const index = message.indexOf(duration);
  if (index === -1) return false;

  const before = message.slice(0, index);
  const after = message.slice(index + duration.length).replace(/^\s*的/, "");
  const normalizeSpace = (text: string) => text.replace(/\s+/g, " ").trim();
  const expected = normalizeSpace(title);
  // Gemini may add a separator where removing the verified duration joins the original text.
  return [before + after, `${before} ${after}`].some((activity) => normalizeSpace(activity).includes(expected));
}

export function explicitConfirmation(text: string, actionType: "create" | "delete" = "create"): { version?: number } | undefined {
  const normalized = text.normalize("NFKC").trim();
  const match = actionType === "delete"
    ? /^(?:(?:好(?:的)?|可以|對)[,、\s]+)?(?:我?確認(?:刪除(?:這(?:個|筆)行程)?)?|(?:請|幫我|請幫我)(?:刪除|刪掉)這(?:個|筆)行程|(?:可以|就)刪(?:除|掉)?(?:吧|了)?|刪除吧)(?:[,、\s]*版本\s*(\d+))?[。!]*$/.exec(normalized)
    : /^(?:(?:好(?:的)?|可以|對)[,、\s]+)?(?:我?確認(?:新增|這個(?:草稿|行程)?)?|就這(?:個|樣)(?:吧|了)?|(?:請|幫我|麻煩幫我)(?:把這個(?:行程|草稿))?(?:記到|加入|加到|放進)(?:\s*Google\s*)?行事曆)(?:[,、\s]*版本\s*(\d+))?[。!]*$/i.exec(normalized);
  if (!match) return undefined;
  const version = match[1] === undefined ? undefined : Number(match[1]);
  return version !== undefined && (!Number.isSafeInteger(version) || version < 1) ? undefined : { version };
}
