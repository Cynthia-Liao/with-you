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
