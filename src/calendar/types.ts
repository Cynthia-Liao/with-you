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
