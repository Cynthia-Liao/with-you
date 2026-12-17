export class CalendarError extends Error {
  constructor(
    readonly code: "CONFIG" | "AUTH" | "API" | "RANGE",
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "CalendarError";
  }
}

export class CalendarWriteError extends Error {
  constructor(readonly code: "AUTH_REJECTED" | "WRITE_REJECTED" | "WRITE_UNKNOWN") {
    super(`Google Calendar write: ${code}.`);
    this.name = "CalendarWriteError";
  }
}
