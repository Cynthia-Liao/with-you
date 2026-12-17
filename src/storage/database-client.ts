import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { activeStatuses, pendingStatuses, waitingStatuses } from "../pending/types";
import { reminderStatuses, reminderTypes } from "../reminder/types";

export const defaultDatabasePath = ".data/with-you.sqlite";
export const activeCondition = statusCondition(activeStatuses);
export const waitingCondition = statusCondition(waitingStatuses);

function statusCondition(statuses: readonly string[]): string {
  return `status IN (${statuses.map((status) => `'${status}'`).join(", ")})`;
}

export class DatabaseClient {
  private readonly connection: DatabaseSync;

  constructor(path: string) {
    try {
      if (path !== ":memory:") {
        path = resolve(path);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        closeSync(openSync(path, "a", 0o600));
      }
      this.connection = new DatabaseSync(path);
    } catch {
      throw new Error("Cannot open the SQLite database. Check SQLITE_DATABASE_PATH and file permissions.");
    }

    try {
      this.connection.exec("PRAGMA busy_timeout = 5000");
      this.transaction(() => this.connection.exec(`
        CREATE TABLE IF NOT EXISTS pending_actions (
          id TEXT PRIMARY KEY NOT NULL,
          user_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          action_type TEXT NOT NULL CHECK (action_type IN ('create', 'delete')),
          status TEXT NOT NULL CHECK (${statusCondition(pendingStatuses)}),
          version INTEGER NOT NULL CHECK (version >= 1),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT,
          finished_at TEXT,
          execution_result TEXT CHECK (execution_result IS NULL OR json_valid(execution_result)),
          payload TEXT NOT NULL CHECK (json_valid(payload)),
          CHECK ((${activeCondition}) = (finished_at IS NULL)),
          CHECK (NOT (${waitingCondition}) OR expires_at IS NOT NULL)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS pending_actions_one_active
          ON pending_actions (user_id) WHERE ${activeCondition};
        CREATE INDEX IF NOT EXISTS pending_actions_waiting_expiry
          ON pending_actions (expires_at) WHERE ${waitingCondition};
        CREATE TABLE IF NOT EXISTS reminders (
          id TEXT PRIMARY KEY NOT NULL,
          calendar_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          event_start_time TEXT NOT NULL,
          reminder_type TEXT NOT NULL CHECK (reminder_type IN (${reminderTypes.map((type) => `'${type}'`).join(", ")})),
          scheduled_at TEXT NOT NULL,
          sent_at TEXT,
          status TEXT NOT NULL CHECK (${statusCondition(reminderStatuses)}),
          error_code TEXT,
          UNIQUE (calendar_id, event_id, event_start_time, reminder_type),
          CHECK ((status = 'SENT') = (sent_at IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS reminders_pending_by_event
          ON reminders (calendar_id, event_id) WHERE status = 'PENDING';
        CREATE TABLE IF NOT EXISTS persona_preferences (
          user_id TEXT PRIMARY KEY NOT NULL,
          persona_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `));
    } catch {
      this.close();
      throw new Error("Cannot initialize the SQLite database.");
    }
  }

  all(sql: string, ...params: SQLInputValue[]): Record<string, SQLOutputValue>[] {
    try {
      return this.connection.prepare(sql).all(...params);
    } catch (error) {
      throw databaseError("SQLite read failed.", error);
    }
  }

  run(sql: string, ...params: SQLInputValue[]): number {
    try {
      return Number(this.connection.prepare(sql).run(...params).changes);
    } catch (error) {
      throw databaseError("SQLite write failed.", error);
    }
  }

  transaction<T>(work: () => T): T {
    this.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction failure.
      }
      throw error;
    }
  }

  close(): void {
    if (this.connection.isOpen) {
      this.connection.close();
    }
  }

  private exec(sql: string): void {
    try {
      this.connection.exec(sql);
    } catch {
      throw new Error("SQLite transaction failed.");
    }
  }
}

export class DatabaseBusyError extends Error {}

function databaseError(message: string, error: unknown): Error {
  const code = (error as { errcode?: number })?.errcode;
  // SQLite stores the primary result code in the low byte of extended codes.
  if (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) {
    return new DatabaseBusyError(message);
  }
  return new Error(message);
}
