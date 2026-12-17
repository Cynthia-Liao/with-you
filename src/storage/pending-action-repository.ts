import type { SQLOutputValue } from "node:sqlite";
import type { PendingAction, PendingStatus } from "../pending/types";
import { activeCondition, type DatabaseClient, waitingCondition } from "./database-client";

export class PendingActionRepository {
  constructor(private readonly database: DatabaseClient) {}

  get(id: string): PendingAction | undefined {
    const [row] = this.database.all("SELECT * FROM pending_actions WHERE id = ?", id);
    return row && toPendingAction(row);
  }

  findActive(userId: string): PendingAction | undefined {
    const [row] = this.database.all(`SELECT * FROM pending_actions WHERE user_id = ? AND ${activeCondition}`, userId);
    return row && toPendingAction(row);
  }

  findExpired(now: Date): PendingAction[] {
    return this.database.all(
      `SELECT * FROM pending_actions WHERE ${waitingCondition} AND expires_at <= ? ORDER BY expires_at, id`,
      now.toISOString(),
    ).map(toPendingAction);
  }

  findExecutingCreates(): PendingAction[] {
    return this.database.all(
      "SELECT * FROM pending_actions WHERE action_type = 'create' AND status = 'EXECUTING' ORDER BY updated_at, id",
    ).map(toPendingAction);
  }

  findExecutingDeletes(): PendingAction[] {
    return this.database.all(
      "SELECT * FROM pending_actions WHERE action_type = 'delete' AND status = 'EXECUTING' ORDER BY updated_at, id",
    ).map(toPendingAction);
  }

  // Insert when no version is supplied. On update, compare and advance the stored version atomically.
  save(action: PendingAction, expectedVersion?: number): boolean {
    const payload = JSON.stringify({ ...action.payload, pendingSwitch: action.pendingSwitch });
    const result = action.executionResult === null ? null : JSON.stringify(action.executionResult);
    if (expectedVersion === undefined) {
      return this.database.run(`
        INSERT INTO pending_actions (
          id, user_id, channel_id, action_type, status, version, created_at, updated_at,
          expires_at, finished_at, execution_result, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) WHERE ${activeCondition} DO NOTHING
      `, action.id, action.userId, action.channelId, action.actionType, action.status, action.version,
      action.createdAt, action.updatedAt, action.expiresAt, action.finishedAt, result, payload) === 1;
    }
    return this.database.run(`
      UPDATE pending_actions SET
        status = ?, version = ?, updated_at = ?, expires_at = ?, finished_at = ?, execution_result = ?, payload = ?
      WHERE id = ? AND user_id = ? AND channel_id = ? AND action_type = ? AND version = ? AND version + 1 = ?
    `, action.status, action.version, action.updatedAt, action.expiresAt, action.finishedAt, result, payload,
    action.id, action.userId, action.channelId, action.actionType, expectedVersion, action.version) === 1;
  }

  transaction<T>(work: () => T): T {
    return this.database.transaction(work);
  }
}

function toPendingAction(row: Record<string, SQLOutputValue>): PendingAction {
  const { pendingSwitch, ...payload } = JSON.parse(row.payload as string);
  const base = {
    ...(pendingSwitch && { pendingSwitch }),
    id: row.id as string,
    userId: row.user_id as string,
    channelId: row.channel_id as string,
    status: row.status as PendingStatus,
    version: row.version as number,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    expiresAt: row.expires_at as string | null,
    finishedAt: row.finished_at as string | null,
    executionResult: row.execution_result === null ? null : JSON.parse(row.execution_result as string),
  };
  return row.action_type === "create"
    ? { ...base, actionType: "create", payload }
    : { ...base, actionType: "delete", payload };
}
