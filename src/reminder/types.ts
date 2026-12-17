export const reminderTypes = ["BEFORE_START", "AT_START"] as const;
export const reminderStatuses = ["PENDING", "SENDING", "SENT", "FAILED", "CANCELLED"] as const;

export type ReminderType = typeof reminderTypes[number];
export type ReminderStatus = typeof reminderStatuses[number];

export interface ReminderKey {
  calendarId: string;
  eventId: string;
  eventStartTime: string;
  reminderType: ReminderType;
}

export interface ReminderJob extends ReminderKey {
  key: string;
  scheduledAt: string;
}

export function reminderJobKey(key: ReminderKey): string {
  return JSON.stringify([key.calendarId, key.eventId, key.eventStartTime, key.reminderType]);
}

export interface ReminderRecord extends ReminderKey {
  id: string;
  scheduledAt: string;
  sentAt: string | null;
  status: ReminderStatus;
  errorCode: string | null;
}

export type ReminderDelivery =
  | { status: "SENT"; sentAt: string }
  | { status: "FAILED" | "CANCELLED"; errorCode: string };

export type ReminderRegistration = {
  reminderType: ReminderType;
  status: "SCHEDULED" | "SKIPPED_PAST" | "ALREADY_HANDLED" | "FAILED";
  recordId: string | null;
  errorCode: string | null;
};

export type ReminderSyncResult = {
  outcome: "COMPLETE" | "PARTIAL";
  records: ReminderRegistration[];
  errorCode: string | null;
};
