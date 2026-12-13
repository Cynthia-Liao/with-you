export class CalendarError extends Error {
  constructor(
    readonly code: "CONFIG" | "AUTH" | "API" | "RANGE",
    message: string,
  ) {
    super(message);
    this.name = "CalendarError";
  }
}
