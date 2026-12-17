const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { Worker } = require("node:worker_threads");
const { ChannelType } = require("discord.js");
const { createChannelNotifier } = require("../dist/discord/notification-service");
const { processPendingExpiration, startPendingExpiration } = require("../dist/pending/expiration");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { buildParserInput } = require("../dist/query/conversation-manager");
const { createMessageHandler } = require("../dist/query/message-handler");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");

const baseTime = Date.parse("2026-12-14T01:00:00Z");
const owner = { userId: "user", channelId: "original-channel" };
const reference = ({ id, userId, channelId, version }) => ({ id, userId, channelId, version });
const draft = { actionType: "create", payload: { title: "測試草稿" } };

function databaseFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "with-you-pending-test-"));
  const path = join(directory, "test.sqlite");
  const databases = [];
  function connect() {
    const database = new DatabaseClient(path);
    databases.push(database);
    return { database, repository: new PendingActionRepository(database) };
  }
  t.after(() => {
    for (const database of databases) {
      database.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return { path, connect, ...connect() };
}

test("creates a SQLite file and restores both action payloads and all base fields after reconnecting", (t) => {
  const fixture = databaseFixture(t);
  const slot = { start: "2026-12-14T09:00:00+08:00", end: "2026-12-14T10:00:00+08:00" };
  const workflow = new PendingActionWorkflow(fixture.repository, () => new Date(baseTime));
  const created = workflow.create(owner, {
    actionType: "create",
    payload: {
      title: "測試", startTime: slot.start, endTime: slot.end, durationMinutes: 60,
      preferredTimeRange: slot, candidateSlots: [slot], pendingClarification: { field: "endTime" },
    },
  });
  const deleted = workflow.create({ ...owner, userId: "another-user" }, {
    actionType: "delete",
    payload: {
      searchKeyword: "測試", searchTimeRange: slot, targetEventId: "event",
      candidateEvents: [{
        eventId: "event", calendarId: "testing", title: "測試", startTime: slot.start, endTime: slot.end,
        createdBy: null, eventType: null, channelId: null, updatedAt: slot.start,
      }],
    },
  });
  assert.ok(existsSync(fixture.path));
  fixture.database.close();
  const { repository } = fixture.connect();
  assert.deepEqual(repository.get(created.id), created);
  assert.deepEqual(repository.findActive(owner.userId), created);
  assert.deepEqual(repository.get(deleted.id), deleted);
});

test("SQLite serializes concurrent creation for the same user across independent connections", async (t) => {
  const { path, repository } = databaseFixture(t);
  const barrier = new SharedArrayBuffer(4);
  const signal = new Int32Array(barrier);
  let ready = 0;
  const create = () => new Promise((done, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseClient } = require(workerData.dist + "/storage/database-client");
      const { PendingActionRepository } = require(workerData.dist + "/storage/pending-action-repository");
      const { PendingActionWorkflow } = require(workerData.dist + "/pending/workflow");
      const db = new DatabaseClient(workerData.path);
      const barrier = new Int32Array(workerData.barrier);
      parentPort.postMessage("ready");
      Atomics.wait(barrier, 0, 0, 5000);
      try {
        new PendingActionWorkflow(new PendingActionRepository(db)).create(workerData.owner, { actionType: "create", payload: {} });
        parentPort.postMessage("created");
      } catch (error) {
        parentPort.postMessage(error.code ?? "unexpected failure");
      } finally {
        db.close();
      }
    `, { eval: true, workerData: { dist: resolve(__dirname, "../dist"), path, owner, barrier } });
    t.after(() => worker.terminate());
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
    });
    worker.on("message", (result) => {
      if (result === "ready") {
        if (++ready === 2) {
          Atomics.store(signal, 0, 1);
          Atomics.notify(signal, 0);
        }
      } else {
        done(result);
      }
    });
  });
  assert.deepEqual((await Promise.all([create(), create()])).sort(), ["ACTIVE_EXISTS", "created"]);
  assert.equal(repository.findActive(owner.userId).status, "COLLECTING");
});

test("enforces ownership, channel, version and state when updating or cancelling a draft", (t) => {
  const { repository, connect } = databaseFixture(t);
  let now = baseTime;
  const workflow = new PendingActionWorkflow(repository, () => new Date(now));
  const original = workflow.create(owner, draft);
  const ref = reference(original);
  assert.equal(original.expiresAt, new Date(baseTime + 300_000).toISOString());
  assert.throws(() => workflow.cancel({ ...ref, userId: "wrong" }), { code: "NOT_FOUND" });
  assert.throws(() => workflow.update({ ...ref, channelId: "wrong" }, draft), { code: "NOT_FOUND" });
  assert.throws(() => workflow.beginExecution(ref), { code: "INVALID_STATE" });
  now += 120_000;
  assert.deepEqual(workflow.update(ref, draft), original);
  assert.throws(() => workflow.update(ref, {
    ...draft, payload: { durationMinutes: 15, startTime: "2026-12-14T09:00:00Z", endTime: "2026-12-14T10:00:00Z" },
  }), { code: "INVALID_DRAFT" });
  const updated = workflow.update(ref, { ...draft, payload: { title: "更新草稿" } }, "AWAITING_SELECTION");
  assert.equal(updated.version, 2);
  assert.equal(updated.expiresAt, new Date(now + 300_000).toISOString());
  assert.throws(() => workflow.update(ref, draft), { code: "STALE_VERSION" });
  const { repository: competing } = connect();
  assert.equal(competing.save({ ...original, version: 2 }, 1), false);
  now = baseTime + 300_000;
  assert.deepEqual(workflow.expireDue(), []);
  const cancelled = workflow.cancel(reference(updated));
  assert.equal(cancelled.status, "CANCELLED");
  assert.deepEqual(repository.get(original.id), cancelled);
  assert.equal(repository.findActive(owner.userId), undefined);
  assert.throws(() => workflow.update(reference(cancelled), draft), { code: "INVALID_STATE" });
  assert.notEqual(workflow.create(owner, draft).id, original.id);
});

test("recovery keeps EXECUTING active and saves completion only from the matching version", (t) => {
  const { database, repository, connect } = databaseFixture(t);
  const workflow = new PendingActionWorkflow(repository, () => new Date(baseTime));
  const pending = workflow.create(owner, draft);
  const confirmation = workflow.update(reference(pending), draft, "AWAITING_CONFIRMATION");
  const executing = workflow.beginExecution(reference(confirmation));
  assert.equal(executing.expiresAt, null);
  database.close();

  const { repository: restored } = connect();
  const recovered = new PendingActionWorkflow(restored, () => new Date(baseTime + 3_600_000));
  assert.deepEqual(recovered.expireDue(), []);
  assert.deepEqual(restored.findActive(owner.userId), executing);
  assert.throws(() => recovered.create(owner, draft), { code: "ACTIVE_EXISTS" });
  assert.throws(() => recovered.beginExecution(reference(confirmation)), { code: "STALE_VERSION" });
  assert.throws(() => recovered.cancel(reference(executing)), { code: "INVALID_STATE" });
  const completed = recovered.finishExecution(reference(executing), "COMPLETED", { eventId: "fake-result" });
  assert.deepEqual(restored.get(pending.id), completed);
  assert.deepEqual(completed.executionResult, { eventId: "fake-result" });
  assert.equal(completed.finishedAt, new Date(baseTime + 3_600_000).toISOString());
  assert.equal(restored.findActive(owner.userId), undefined);
  assert.throws(() => recovered.finishExecution(reference(completed), "COMPLETED"), { code: "INVALID_STATE" });
});

test("at five minutes marks the waiting action EXPIRED once and notifies its original Discord channel", async (t) => {
  const { database, repository, connect } = databaseFixture(t);
  let now = baseTime;
  const original = new PendingActionWorkflow(repository, () => new Date(now)).create(owner, draft);
  database.close();

  const { repository: restored } = connect();
  const workflow = new PendingActionWorkflow(restored, () => new Date(now));
  const send = t.mock.fn(async () => {});
  const fetch = t.mock.fn(async () => ({ type: ChannelType.GuildText, send }));
  const notify = createChannelNotifier({ channels: { fetch } });

  now = baseTime + 299_999;
  await processPendingExpiration(workflow, notify);
  assert.deepEqual(restored.findActive(owner.userId), original);
  assert.equal(send.mock.callCount(), 0);

  now++;
  assert.throws(() => workflow.update(reference(original), draft), { code: "EXPIRED" });
  assert.deepEqual(restored.findExpired(new Date(now)), [original]);
  const stop = startPendingExpiration(workflow, notify);
  t.after(stop);
  await delay(0);
  const expired = restored.get(original.id);
  assert.equal(expired.status, "EXPIRED");
  assert.equal(expired.expiresAt, original.expiresAt);
  assert.equal(expired.finishedAt, new Date(now).toISOString());
  assert.deepEqual(expired.payload, draft.payload);
  assert.equal(restored.findActive(owner.userId), undefined);
  assert.deepEqual(fetch.mock.calls[0].arguments, [owner.channelId]);
  assert.match(send.mock.calls[0].arguments[0].content, /已逾時/);
  await processPendingExpiration(workflow, notify);
  assert.equal(send.mock.callCount(), 1);
});

test("notification failure preserves expired rows and does not block other notifications", async (t) => {
  const { repository } = databaseFixture(t);
  let now = baseTime;
  const workflow = new PendingActionWorkflow(repository, () => new Date(now));
  const first = workflow.create(owner, draft);
  const second = workflow.create({ userId: "another", channelId: "second" }, draft);
  now += 300_000;
  const notify = t.mock.fn(async (channel) => {
    if (channel === owner.channelId) throw new Error("mock private Discord failure");
  });
  const error = t.mock.method(console, "error", () => {});
  await processPendingExpiration(workflow, notify);
  assert.equal(notify.mock.callCount(), 2);
  assert.deepEqual(error.mock.calls[0].arguments, ["Pending Action expiration notification failed."]);
  assert.equal(repository.get(first.id).status, "EXPIRED");
  assert.equal(repository.get(second.id).status, "EXPIRED");
});

test("the running expiration worker checks deadlines after the startup scan", { timeout: 4000 }, async (t) => {
  const { repository } = databaseFixture(t);
  let now = baseTime;
  const workflow = new PendingActionWorkflow(repository, () => new Date(now));
  const action = workflow.create(owner, draft);
  let delivered;
  const notification = new Promise((resolve) => { delivered = resolve; });
  const stop = startPendingExpiration(workflow, async (channelId) => delivered(channelId));
  t.after(stop);
  assert.equal(repository.get(action.id).status, "COLLECTING");
  now = baseTime + 300_000;
  // The production interval is unref'ed. Keep the test process alive until its next tick.
  const guard = setTimeout(() => delivered("timeout"), 3000);
  t.after(() => clearTimeout(guard));
  assert.equal(await notification, owner.channelId);
  assert.equal(repository.get(action.id).status, "EXPIRED");
});

test("Conversation Manager exposes only current same-channel context and a read-only query leaves it intact", async (t) => {
  const { repository } = databaseFixture(t);
  const now = new Date();
  const message = { ...owner, messageId: "message", text: "今天有什麼行程？", receivedAt: now.toISOString() };
  const workflow = new PendingActionWorkflow(repository, () => now);
  assert.equal(buildParserInput(message, "Asia/Taipei", repository, now).activePendingAction, undefined);
  const action = workflow.create(owner, draft);
  assert.deepEqual(buildParserInput(message, "Asia/Taipei", repository, now).activePendingAction, {
    actionType: "create", status: "COLLECTING",
  });
  for (const other of [{ ...message, userId: "wrong" }, { ...message, channelId: "wrong" }]) {
    assert.equal(buildParserInput(other, "Asia/Taipei", repository, now).activePendingAction, undefined);
  }
  assert.equal(buildParserInput(message, "Asia/Taipei", repository, new Date(+now + 300_000)).activePendingAction, undefined);

  const range = { start: "2026-12-13T16:00:00Z", end: "2026-12-14T16:00:00Z" };
  const parse = t.mock.fn(async () => ({ intent: "query_events", range }));
  const listEvents = t.mock.fn(async () => []);
  const handle = createMessageHandler("Asia/Taipei", { parse }, new WorkflowManager({ listEvents }), {
    async generate(context) { assert.equal(context.type, "query_result"); return "查詢完成"; },
  }, repository);
  const notify = t.mock.fn(async () => {});
  await handle(message, notify);
  assert.deepEqual(parse.mock.calls[0].arguments[0].activePendingAction, { actionType: "create", status: "COLLECTING" });
  assert.deepEqual(listEvents.mock.calls[0].arguments, [range]);
  assert.deepEqual(repository.get(action.id), action);
  assert.deepEqual(notify.mock.calls[0].arguments, ["查詢完成"]);
  workflow.cancel(reference(action));
  assert.equal(buildParserInput(message, "Asia/Taipei", repository, now).activePendingAction, undefined);
});

test("rolls back pending writes if a transaction throws", (t) => {
  const { repository } = databaseFixture(t);
  const workflow = new PendingActionWorkflow(repository, () => new Date(baseTime));
  assert.throws(() => repository.transaction(() => {
    workflow.create(owner, draft);
    throw new Error("mock transaction failure");
  }), { message: "mock transaction failure" });
  assert.equal(repository.findActive(owner.userId), undefined);
});
