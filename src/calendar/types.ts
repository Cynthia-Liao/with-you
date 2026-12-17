export interface TimeRange {
  start: string;
  end: string;
}

export interface CalendarEvent {
  eventId: string;
  calendarId: string;
  title: string;
  startTime: string;
  endTime: string;
  createdBy: string | null;
  eventType: string | null;
  channelId: string | null;
  updatedAt: string;
}

export interface CreateEventInput {
  eventId: string;
  title: string;
  startTime: string;
  endTime: string;
  channelId: string;
}

export const eventSource = { createdBy: "discord-scheduler", eventType: "event" } as const;

export type DeleteEventSummary = Pick<CalendarEvent, "eventId" | "calendarId" | "title" | "startTime" | "endTime"> & {
  etag: string;
};

export type DeleteEventInput = Pick<DeleteEventSummary, "calendarId" | "eventId" | "etag">;

export type DeleteEventLookup =
  | { status: "found"; event: DeleteEventSummary }
  | { status: "absent" | "ineligible" };

export type DeleteEventResult = "deleted" | "changed" | "check_absence";
