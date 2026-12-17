import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { parseTimestamp } from "../calendar/time";
import type { ReminderDelivery, ReminderKey, ReminderRecord, ReminderStatus, ReminderType } from "../reminder/types";
import type { DatabaseClient } from "./database-client";

export class ReminderRepository {
  constructor(private readonly database: DatabaseClient) {}

  findByKey(key: ReminderKey): ReminderRecord | undefined {
    const [row] = this.database.all(`
      SELECT * FROM reminders
      WHERE calendar_id = ? AND event_id = ? AND event_start_time = ? AND reminder_type = ?
    `, key.calendarId, key.eventId, utc(key.eventStartTime), key.reminderType);
    return row && toRecord(row);
  }

  findPending(calendarId: string, eventId?: string): ReminderRecord[] {
    const query = "SELECT * FROM reminders WHERE calendar_id = ? AND status = 'PENDING'";
    const rows = eventId === undefined ? this.database.all(query, calendarId)
      : this.database.all(query + " AND event_id = ?", calendarId, eventId);
    return rows.map(toRecord);
  }

  savePending(key: ReminderKey, scheduledAt: string): ReminderRecord {
    this.database.run(`
      INSERT INTO reminders (id, calendar_id, event_id, event_start_time, reminder_type, scheduled_at, status)
      VALUES (?, ?, ?, ?, ?, ?, 'PENDING')
      ON CONFLICT (calendar_id, event_id, event_start_time, reminder_type) DO NOTHING
    `, randomUUID(), key.calendarId, key.eventId, utc(key.eventStartTime), key.reminderType, utc(scheduledAt));
    const record = this.findByKey(key);
    if (!record) throw new Error("Reminder record could not be loaded.");
    return record;
  }

  setRegistrationError(id: string, errorCode: string | null): void {
    this.database.run("UPDATE reminders SET error_code = ? WHERE id = ? AND status = 'PENDING'", errorCode, id);
  }

  claim(id: string): boolean {
    return this.database.run(`
      UPDATE reminders SET status = 'SENDING', error_code = NULL WHERE id = ? AND status = 'PENDING'
    `, id) === 1;
  }

  cancelPending(id: string, errorCode: string): boolean {
    return this.database.run(`
      UPDATE reminders SET status = 'CANCELLED', error_code = ? WHERE id = ? AND status = 'PENDING'
    `, errorCode, id) === 1;
  }

  reopenIfInvalidated(id: string): boolean {
    return this.database.run(`
      UPDATE reminders SET status = 'PENDING', error_code = NULL
      WHERE id = ? AND status = 'CANCELLED'
        AND error_code IN ('EVENT_CHANGED', 'EVENT_NOT_FOUND', 'EVENT_INELIGIBLE', 'CHANNEL_CHANGED')
    `, id) === 1;
  }

  finish(id: string, result: ReminderDelivery): boolean {
    return this.database.run(`
      UPDATE reminders SET status = ?, sent_at = ?, error_code = ? WHERE id = ? AND status = 'SENDING'
    `, result.status, result.status === "SENT" ? utc(result.sentAt) : null,
    result.status === "SENT" ? null : result.errorCode, id) === 1;
  }
}

function utc(timestamp: string): string {
  return new Date(parseTimestamp(timestamp)).toISOString();
}

function toRecord(row: Record<string, SQLOutputValue>): ReminderRecord {
  return {
    id: row.id as string,
    calendarId: row.calendar_id as string,
    eventId: row.event_id as string,
    eventStartTime: row.event_start_time as string,
    reminderType: row.reminder_type as ReminderType,
    scheduledAt: row.scheduled_at as string,
    sentAt: row.sent_at as string | null,
    status: row.status as ReminderStatus,
    errorCode: row.error_code as string | null,
  };
}
