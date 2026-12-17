const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { ChannelType } = require("discord.js");
const { CalendarError, CalendarWriteError } = require("../dist/calendar/errors");
const { CalendarService } = require("../dist/calendar/calendar-service");
const { GoogleCalendarClient } = require("../dist/calendar/google-calendar-client");
const { createChannelNotifier } = require("../dist/discord/notification-service");
const { LlmClient } = require("../dist/llm/client");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { ConfirmationWorkflow } = require("../dist/query/confirmation-workflow");
const { CreateEventWorkflow } = require("../dist/query/create-workflow");
const { createInteractionHandler, createMessageHandler } = require("../dist/query/message-handler");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { Scheduler } = require("../dist/reminder/scheduler");
const { ReminderService } = require("../dist/reminder/service");
const { ReminderSync } = require("../dist/reminder/sync");
const { readReminderSyncPolicy, syncRangeAt } = require("../dist/reminder/sync-policy");
const { startReminderSynchronization } = require("../dist/reminder/sync-schedule");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");
const { ReminderRepository } = require("../dist/storage/reminder-repository");

const zone = "Asia/Taipei";
const now = "2026-12-15T06:40:00.000Z";
const before = "2026-12-15T06:50:00.000Z";
const startTime = "2026-12-15T07:00:00.000Z";
const endTime = "2026-12-15T08:00:00.000Z";
const owner = { userId: "123456789012345678", channelId: "234567890123456789" };
const event = {
  calendarId: "test-calendar", eventId: "test-event", title: "讀 paper", startTime, endTime,
  createdBy: "discord-scheduler", eventType: "event", channelId: owner.channelId, updatedAt: now,
};

function fakeTime(initial = now) {
  let current = typeof initial === "string" ? Date.parse(initial) : initial;
  const entries = new Map();
  return {
    clock: () => current,
    count: () => entries.size,
    driver: {
      setTimeout(callback, delay) {
        const key = {};
        entries.set(key, { callback, due: current + delay });
        return key;
      },
      clearTimeout(key) { entries.delete(key); },
    },
    async advanceTo(target) {
      current = typeof target === "string" ? Date.parse(target) : target;
      for (const [key, { callback, due }] of [...entries]) {
        if (due > current) continue;
        entries.delete(key);
        callback();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function fixture(t, options = {}) {
  const time = fakeTime(options.initial);
  const db = new DatabaseClient(options.path ?? ":memory:");
  const repo = new ReminderRepository(db);
  const scheduler = new Scheduler(time.clock, time.driver);
  t.after(async () => { await scheduler.close(); db.close(); });
  const load = t.mock.fn(options.load ?? (async () => event));
  const send = t.mock.fn(options.send ?? (async () => {}));
  const fetch = t.mock.fn(options.fetch ?? (async () => ({ type: ChannelType.GuildText, send })));
  const generator = new ResponseGenerator(options.llm, "mock", undefined, true);
  const service = new ReminderService(repo, load, generator, createChannelNotifier({ channels: { fetch } }), zone, time.clock);
  const sync = new ReminderSync(repo, scheduler, service, time.clock);
  const records = () => db.all("SELECT * FROM reminders ORDER BY scheduled_at");
  return { db, repo, scheduler, generator, time, load, send, fetch, service, sync, records };
}

test("兩筆提醒持久化，無需訊息即在指定時間向來源頻道發送，並重新讀取事件", async (t) => {
  const generateJson = t.mock.fn(async () => ({ response: "{{timing}}就是{{event}}的開始時間（{{start}}）。" }));
  const app = fixture(t, { llm: { generateJson }, load: async () => ({ ...event, title: "新版 paper" }) });
  const result = app.sync.syncEvent(event);
  assert.deepEqual(result.records.map(({ status }) => status), ["SCHEDULED", "SCHEDULED"]);
  assert.deepEqual(app.records().map(({ status, scheduled_at }) => [status, scheduled_at]), [["PENDING", before], ["PENDING", startTime]]);
  await app.time.advanceTo(Date.parse(before) - 1);
  assert.equal(app.send.mock.callCount(), 0);
  await app.time.advanceTo(Date.parse(before) + 2_500);
  await app.time.advanceTo(startTime);
  assert.deepEqual(app.send.mock.calls.map(({ arguments: [part] }) => part.enforceNonce), [true, true]);
  assert.equal(new Set(app.send.mock.calls.map(({ arguments: [part] }) => part.nonce)).size, 2);
  assert.deepEqual(app.load.mock.calls.map((call) => call.arguments), [[event.calendarId, event.eventId], [event.calendarId, event.eventId]]);
  assert.deepEqual(app.fetch.mock.calls.map((call) => call.arguments), [[event.channelId], [event.channelId]]);
  const [first, second] = app.send.mock.calls.map(({ arguments: [part] }) => part.content);
  assert.match(first, /10 分鐘.*新版 paper.*下午三點/);
  assert.match(second, /^現在.*新版 paper.*下午三點/);
  const request = generateJson.mock.calls[0].arguments;
  assert.equal(request[2].scenario, "reminder");
  assert.ok(Object.hasOwn(request[2].references, "{{timing}}"));
  assert.deepEqual(request[4], { timeoutMs: 3000, retries: 0 });
  assert.deepEqual(app.records().map(({ status, sent_at }) => [status, sent_at]),
    [["SENT", "2026-12-15T06:50:02.500Z"], ["SENT", startTime]]);
});

test("只註冊未到期提醒，排除手動、全天、無效時間及無效頻道事件", (t) => {
  const app = fixture(t, { initial: "2026-12-15T06:55:00.000Z" });
  for (const changes of [{ createdBy: null }, { channelId: "invalid" }, { channelId: null },
    { startTime: "2026-12-15", endTime: "2026-12-16" }, { endTime: event.startTime }]) {
    assert.deepEqual(app.sync.syncEvent({ ...event, ...changes }).records, []);
  }
  assert.equal(app.time.count(), 0);
  assert.equal(app.records().length, 0);
  assert.deepEqual(app.sync.syncEvent(event).records.map(({ status }) => status), ["SKIPPED_PAST", "SCHEDULED"]);
  assert.deepEqual(app.records().map(({ reminder_type }) => reminder_type), ["AT_START"]);
});

test("事件開始後或結束後不補註冊", async (t) => {
  const app = fixture(t, { initial: Date.parse(startTime) + 1 });
  for (const time of [Date.parse(startTime) + 1, Date.parse(endTime) + 1]) {
    await app.time.advanceTo(time);
    assert.deepEqual(app.sync.syncEvent(event).records.map(({ status }) => status), ["SKIPPED_PAST", "SKIPPED_PAST"]);
    assert.equal(app.records().length, 0);
    assert.equal(app.time.count(), 0);
  }
});

test("同一絕對時間跨 ISO 表示法去重，紀錄跨連線持久化而 timer 不會自動恢復", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "with-you-reminder-"));
  const path = join(directory, "test.sqlite");
  const app = fixture(t, { path });
  const initial = app.sync.syncEvent(event).records;
  const same = { ...event, startTime: "2026-12-15T15:00:00+08:00", endTime: "2026-12-15T16:00:00+08:00" };
  assert.deepEqual(app.sync.syncEvent(same).records, initial);
  assert.equal(app.time.count(), 2);
  await app.scheduler.close();
  assert.equal(app.time.count(), 0);
  app.db.close();

  const reopened = fixture(t, { path });
  t.after(async () => { await reopened.scheduler.close(); reopened.db.close(); rmSync(directory, { recursive: true, force: true }); });
  const [job] = reopened.service.plan(same).map(({ job }) => job);
  assert.equal(reopened.repo.findByKey({ ...job, eventStartTime: same.startTime }).id, initial[0].recordId);
  assert.equal(reopened.records().length, 2);
  assert.equal(reopened.time.count(), 0);
  assert.deepEqual(reopened.sync.syncEvent(same).records, initial);
  assert.equal(reopened.time.count(), 2);
});

test("兩個並行觸發只發送一次，Discord 成功回應前維持 SENDING", async (t) => {
  let acknowledge;
  const waiting = new Promise((resolve) => { acknowledge = resolve; });
  const app = fixture(t, { send: async () => waiting });
  const [{ job }] = app.service.plan(event);
  app.repo.savePending(job, job.scheduledAt);
  await app.time.advanceTo(before);
  const first = app.service.execute(job);
  await app.service.execute(job);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.repo.findByKey(job).status, "SENDING");
  assert.equal(app.repo.findByKey(job).sentAt, null);
  assert.equal(app.send.mock.callCount(), 1);
  acknowledge();
  await first;
  await app.service.execute(job);
  assert.equal(app.send.mock.callCount(), 1);
  assert.equal(app.repo.findByKey(job).status, "SENT");
  assert.equal(app.sync.syncEvent(event).records[0].status, "ALREADY_HANDLED");
  assert.equal(app.time.count(), 1);
});

for (const [name, options, status, errorCode] of [
  ["事件刪除", { load: async () => null }, "CANCELLED", "EVENT_NOT_FOUND"],
  ["開始時間改變", { load: async () => ({ ...event, startTime: "2026-12-15T07:01:00Z" }) }, "CANCELLED", "EVENT_CHANGED"],
  ["Bot 標記移除", { load: async () => ({ ...event, createdBy: null }) }, "CANCELLED", "EVENT_INELIGIBLE"],
  ["Calendar 查詢失敗", { load: async () => { throw new Error("mock"); } }, "FAILED", "CALENDAR_LOOKUP_FAILED"],
  ["Discord 頻道不存在", { fetch: async () => null }, "FAILED", "CHANNEL_UNAVAILABLE"],
  ["Discord 拒絕存取", { fetch: async () => { throw { status: 403 }; } }, "FAILED", "CHANNEL_FORBIDDEN"],
  ["Discord 發送結果不明", { send: async () => { throw new Error("connection reset"); } }, "FAILED", "DISCORD_DELIVERY_UNKNOWN"],
]) {
  test(name + "時保存適當狀態且不重送", async (t) => {
    const app = fixture(t, options);
    app.sync.syncEvent(event);
    await app.time.advanceTo(before);
    const [{ job }] = app.service.plan(event);
    const record = app.repo.findByKey(job);
    assert.deepEqual([record.status, record.errorCode, record.sentAt], [status, errorCode, null]);
    await app.service.execute(job);
    assert.equal(app.send.mock.callCount(), options.send ? 1 : 0);
  });
}

test("timer 過度延遲時保留取消紀錄且不補發；長排程不會在 Node 上限時提前執行", async (t) => {
  const app = fixture(t);
  app.sync.syncEvent(event);
  await app.time.advanceTo(Date.parse(before) + 60_001);
  assert.equal(app.records()[0].error_code, "MISSED_DEADLINE");
  assert.equal(app.load.mock.callCount(), 0);
  const time = fakeTime(0);
  const scheduler = new Scheduler(time.clock, time.driver);
  const run = t.mock.fn(async () => {});
  const limit = 2_147_483_647;
  assert.equal(scheduler.schedule("long", limit + 5, run), true);
  assert.equal(scheduler.schedule("long", 0, run), false);
  scheduler.schedule("cancel", limit, run);
  assert.equal(scheduler.cancel("cancel"), true);
  await time.advanceTo(limit);
  assert.equal(run.mock.callCount(), 0);
  await time.advanceTo(limit + 5);
  assert.equal(run.mock.callCount(), 1);
  scheduler.schedule("closing", limit + 10, run);
  await scheduler.close();
  assert.equal(time.count(), 0);
});

test("關閉 Scheduler 會等待已開始的工作，並移除後續 timer", async () => {
  const time = fakeTime(0);
  const scheduler = new Scheduler(time.clock, time.driver);
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  scheduler.schedule("running", 1, () => waiting);
  scheduler.schedule("future", 2, async () => assert.fail("未取消未來工作"));
  await time.advanceTo(1);
  let closed = false;
  const closing = scheduler.close().then(() => { closed = true; });
  assert.equal(time.count(), 0);
  await Promise.resolve();
  assert.equal(closed, false);
  finish();
  await closing;
  assert.equal(closed, true);
});

test("Gemini 失敗或輸出越界仍發出固定模板，實際 Gemini client 使用單次請求及短逾時", async (t) => {
  const models = { generateContent: t.mock.fn(async () => { throw { status: 503 }; }) };
  const failed = fixture(t, { llm: new LlmClient(models) });
  failed.sync.syncEvent(event);
  await failed.time.advanceTo(before);
  assert.match(failed.send.mock.calls[0].arguments[0].content, /^約 10 分鐘.*讀 paper.*下午三點/);
  assert.equal(models.generateContent.mock.callCount(), 1);
  const { config } = models.generateContent.mock.calls[0].arguments[0];
  assert.deepEqual(config.httpOptions, { timeout: 3000, retryOptions: { attempts: 1 } });
  assert.equal(config.automaticContinuation, false);
  assert.ok(config.abortSignal instanceof AbortSignal);

  const invalid = fixture(t, { llm: { generateJson: async () => ({ opening: "已完成，五分鐘後會再提醒你。" }) } });
  invalid.sync.syncEvent(event);
  await invalid.time.advanceTo(startTime);
  assert.match(invalid.send.mock.calls[0].arguments[0].content, /^已到.*讀 paper.*下午三點/);
  assert.doesNotMatch(invalid.send.mock.calls[0].arguments[0].content, /已完成|再提醒/);
});

test("Gemini 請求逾時只嘗試一次，提醒仍照常發送", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  const models = { generateContent: t.mock.fn(async ({ config }) => config.abortSignal.throwIfAborted()) };
  const app = fixture(t, { llm: new LlmClient(models) });
  app.sync.syncEvent(event);
  await app.time.advanceTo(before);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[3000]]);
  assert.equal(models.generateContent.mock.callCount(), 1);
  assert.match(app.send.mock.calls[0].arguments[0].content, /^約 10 分鐘.*讀 paper/);
  assert.equal(app.records()[0].status, "SENT");
});

function confirmationFixture(t, { registrationFailures = 0, writeError } = {}) {
  const app = fixture(t);
  const repository = new PendingActionRepository(app.db);
  const pending = new PendingActionWorkflow(repository, () => new Date(app.time.clock()));
  const stored = new Map();
  const createEvent = t.mock.fn(async (input) => {
    if (writeError) throw writeError;
    const created = { ...event, ...input };
    stored.set(created.eventId, created);
    return created;
  });
  const calendar = {
    calendarId: event.calendarId, createEvent,
    checkConflict: async () => [],
    getEvent: async (id) => stored.get(id) ?? null,
  };
  const schedule = t.mock.fn((key, at, run) => {
    if (at === Date.parse(before) && registrationFailures > 0) {
      registrationFailures--;
      throw new Error("cannot arm test timer");
    }
    return app.scheduler.schedule(key, at, run);
  });
  const scheduler = { schedule, has: (key) => app.scheduler.has(key), cancel: (key) => app.scheduler.cancel(key) };
  const sync = new ReminderSync(app.repo, scheduler, app.service, app.time.clock);
  const drafts = new CreateEventWorkflow(calendar, pending);
  const confirmation = new ConfirmationWorkflow(owner.userId, repository, pending, async () => calendar, drafts, sync);
  const workflow = new WorkflowManager(calendar, drafts, confirmation);
  const action = pending.create(owner, { actionType: "create", payload: {} });
  const payload = { title: event.title, startTime, endTime };
  const ready = pending.update(action, { actionType: "create", payload }, "AWAITING_CONFIRMATION");
  const button = { ...owner, version: ready.version, actionId: ready.id, operation: "confirm" };
  return { ...app, repository, pending, ready, workflow, confirmation, button, stored, createEvent, schedule, sync };
}

for (const entry of ["自然語言", "Discord 按鈕"]) {
  test(entry + "確認共用 Calendar 寫入及提醒註冊", async (t) => {
    const app = confirmationFixture(t);
    const parse = t.mock.fn(async () => ({ intent: "confirm_draft", relationship: "current", dateText: "", fields: {} }));
    const reply = t.mock.fn(async () => {});
    if (entry === "自然語言") {
      const handle = createMessageHandler(zone, { parse }, app.workflow, app.generator, app.repository);
      await handle({ ...owner, receivedAt: now, messageId: "test", text: "就這個吧" }, reply);
    } else {
      const handle = createInteractionHandler(zone, app.workflow, app.generator);
      await handle(app.button, reply);
    }
    assert.equal(app.createEvent.mock.callCount(), 1);
    assert.equal(parse.mock.callCount(), entry === "自然語言" ? 1 : 0);
    assert.match(reply.mock.calls[0].arguments[0], /已新增行程[\s\S]*已安排開始前十分鐘及開始當下的提醒/);
    const action = app.repository.get(app.ready.id);
    assert.equal(action.status, "COMPLETED");
    assert.equal(action.executionResult.outcome, "created");
    assert.deepEqual(app.records().map((record) => record.event_id), [action.executionResult.eventId, action.executionResult.eventId]);
    assert.equal(app.time.count(), 2);
  });
}

test("其中一筆提醒無法註冊時保留 Calendar 事件與個別結果，重複確認不再寫入", async (t) => {
  const app = confirmationFixture(t, { registrationFailures: 2 });
  const result = await app.workflow.handleButton(app.button, zone);
  const action = app.repository.get(app.ready.id);
  assert.equal(result.type, "event_created");
  assert.equal(action.status, "PARTIALLY_COMPLETED");
  assert.equal(action.executionResult.outcome, "created");
  assert.equal(app.stored.has(action.executionResult.eventId), true);
  assert.deepEqual(result.reminders, action.executionResult.reminders);
  assert.deepEqual(result.reminders.records.map(({ status }) => status), ["FAILED", "SCHEDULED"]);
  assert.deepEqual(app.records().map(({ error_code }) => error_code), ["SCHEDULER_REGISTRATION_FAILED", null]);
  assert.match(await app.generator.generate(result), /已安排開始當下的提醒。\n提醒尚未完整建立/);
  assert.equal(app.time.count(), 1);
  assert.equal((await app.workflow.handleButton(app.button, zone)).reason, "already_completed");
  assert.equal(app.createEvent.mock.callCount(), 1);
  assert.equal(app.schedule.mock.calls.filter((call) => call.arguments[1] === Date.parse(before)).length, 2);
  const created = app.stored.get(action.executionResult.eventId);
  assert.equal((await app.sync.syncRange(fakeCalendar([created]), rangeFor(app))).complete, true);
  assert.equal(app.time.count(), 2);
  assert.ok(app.records().every((record) => record.status === "PENDING" && record.error_code === null));
  assert.equal(app.repository.get(app.ready.id).status, "PARTIALLY_COMPLETED");
});

test("Calendar 寫入失敗時沒有提醒，且不註冊 timer", async (t) => {
  const app = confirmationFixture(t, { writeError: new CalendarWriteError("WRITE_REJECTED") });
  assert.equal((await app.workflow.handleButton(app.button, zone)).type, "event_write_failed");
  assert.equal(app.repository.get(app.ready.id).status, "FAILED");
  assert.equal(app.records().length, 0);
  assert.equal(app.time.count(), 0);
});

test("T06 啟動查證成功後接續註冊提醒，Calendar 不重寫", async (t) => {
  const app = confirmationFixture(t);
  const eventId = app.ready.id.replaceAll("-", "");
  const result = { eventId, calendarId: event.calendarId };
  const executing = app.pending.beginExecution(app.ready, { ...result, phase: "prepared" });
  app.pending.recordExecution(executing, { ...result, phase: "dispatched" });
  app.stored.set(eventId, { ...event, eventId });
  await app.confirmation.recover();
  const action = app.repository.get(app.ready.id);
  assert.equal(action.status, "COMPLETED");
  assert.equal(action.executionResult.outcome, "created");
  assert.equal(action.executionResult.reminders.outcome, "COMPLETE");
  assert.equal(app.createEvent.mock.callCount(), 0);
  assert.equal(app.records().length, 2);
  assert.equal(app.time.count(), 2);
});

const policy = readReminderSyncPolicy({}, zone);
const rangeFor = (app) => syncRangeAt(app.time.clock(), policy);
const fakeCalendar = (events = [], lookup = async () => null) => ({
  calendarId: event.calendarId,
  listEvents: async () => events,
  getEvent: lookup,
});

function googleEvent(source) {
  return {
    id: source.eventId, summary: source.title, updated: source.updatedAt,
    start: { dateTime: source.startTime }, end: { dateTime: source.endTime },
    extendedProperties: { private: { createdBy: source.createdBy, eventType: source.eventType, channelId: source.channelId } },
  };
}

test("真實 SQLite 重啟後恢復未到期的 PENDING，保留 SENT、SENDING 及過期歷史", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "with-you-reminder-recovery-"));
  const path = join(directory, "test.sqlite");
  const sentEvent = { ...event, eventId: "already-sent" };
  const uncertain = { ...event, eventId: "maybe-sent" };
  const pending = { ...event, eventId: "pending" };
  const initial = fixture(t, { path });
  for (const entry of [sentEvent, uncertain, pending]) initial.sync.syncEvent(entry);
  function beforeRecord(entry) {
    const [{ job }] = initial.service.plan(entry);
    return initial.repo.findByKey(job);
  }
  const sent = beforeRecord(sentEvent);
  initial.repo.claim(sent.id);
  initial.repo.finish(sent.id, { status: "SENT", sentAt: before });
  const unknown = beforeRecord(uncertain);
  initial.repo.claim(unknown.id);
  await initial.scheduler.close();
  initial.db.close();

  const resumed = fixture(t, { path, initial: Date.parse(before) + 5_000 });
  t.after(async () => {
    await resumed.scheduler.close();
    resumed.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const list = fakeCalendar([sentEvent, uncertain, pending]);
  assert.equal(resumed.time.count(), 0);
  assert.deepEqual(await resumed.sync.syncRange(list, rangeFor(resumed)), { complete: true, retryable: false });
  const state = (id, type) => resumed.records().find((entry) => entry.event_id === id && entry.reminder_type === type);
  assert.equal(state("already-sent", "BEFORE_START").status, "SENT");
  assert.equal(state("maybe-sent", "BEFORE_START").status, "SENDING");
  assert.equal(state("pending", "BEFORE_START").error_code, "MISSED_DEADLINE");
  assert.equal(state("pending", "BEFORE_START").status, "CANCELLED");
  assert.equal(resumed.time.count(), 3);
  assert.equal(resumed.send.mock.callCount(), 0);
  await resumed.sync.syncRange(list, rangeFor(resumed));
  assert.equal(resumed.time.count(), 3);
  assert.equal(resumed.records().length, 6);
});

test("每日同步採 APP_TIMEZONE 的 04:00，補建遺漏提醒並保留七天滾動範圍", async (t) => {
  const initial = "2026-12-14T19:50:00.000Z";
  const daily = "2026-12-14T20:00:00.000Z";
  const app = fixture(t, { initial });
  const listEvents = t.mock.fn(async () => []);
  const calendar = { ...fakeCalendar(), listEvents };
  const calls = [];
  const schedule = startReminderSynchronization(app.scheduler, policy, (range, startup) => {
    calls.push({ range, startup });
    return app.sync.syncRange(calendar, range);
  }, app.time.clock);
  t.after(() => schedule.stop());
  await schedule.ready;
  listEvents.mock.mockImplementation(async () => [event]);
  await app.time.advanceTo(Date.parse(daily) - 1);
  assert.equal(calls.length, 1);
  assert.equal(app.records().length, 0);
  await app.time.advanceTo(daily);
  assert.equal(app.records().length, 2);
  assert.equal(app.time.count(), 3);
  assert.deepEqual(calls, [
    { range: { start: "2026-12-14T19:50:00Z", end: "2026-12-21T19:50:00Z" }, startup: true },
    { range: { start: "2026-12-14T20:00:00Z", end: "2026-12-21T20:00:00Z" }, startup: false },
  ]);
});

test("啟動 Calendar 暫時失敗只重試一次，仍保留每日排程和原提醒", async (t) => {
  const app = fixture(t);
  app.sync.syncEvent(event);
  const listEvents = t.mock.fn(async () => { throw new CalendarError("API", "mock", true); });
  const calendar = { ...fakeCalendar(), listEvents };
  const log = t.mock.method(console, "error", () => {});
  const lifecycle = startReminderSynchronization(app.scheduler, policy,
    (range) => app.sync.syncRange(calendar, range), app.time.clock);
  t.after(() => lifecycle.stop());
  await lifecycle.ready;
  assert.equal(listEvents.mock.callCount(), 1);
  assert.deepEqual(app.records().map(({ status }) => status), ["PENDING", "PENDING"]);
  await app.time.advanceTo(Date.parse(now) + 30_000);
  assert.equal(listEvents.mock.callCount(), 2);
  await app.time.advanceTo(Date.parse(now) + 90_000);
  assert.equal(listEvents.mock.callCount(), 2);
  assert.equal(app.time.count(), 3);
  assert.equal(log.mock.callCount(), 2);
});

test("啟動重試在 Calendar 恢復後重建待發 timer，且永不補發離線期間的提醒", async (t) => {
  const app = fixture(t, { initial: "2026-12-15T06:55:00Z" });
  for (const { job } of app.service.plan(event)) app.repo.savePending(job, job.scheduledAt);
  let unavailable = true;
  const listEvents = t.mock.fn(async () => {
    if (unavailable) throw new CalendarError("API", "mock", true);
    return [event];
  });
  const calendar = { ...fakeCalendar(), listEvents };
  t.mock.method(console, "error", () => {});
  const lifecycle = startReminderSynchronization(app.scheduler, policy,
    (range) => app.sync.syncRange(calendar, range), app.time.clock);
  t.after(() => lifecycle.stop());
  await lifecycle.ready;
  assert.equal(app.time.count(), 2);
  assert.deepEqual(app.records().map(({ status }) => status), ["CANCELLED", "PENDING"]);
  unavailable = false;
  await app.time.advanceTo("2026-12-15T06:55:30Z");
  assert.equal(listEvents.mock.callCount(), 2);
  assert.equal(app.time.count(), 2);
  assert.equal(app.send.mock.callCount(), 0);
  await app.time.advanceTo(startTime);
  assert.equal(app.send.mock.callCount(), 1);
  assert.deepEqual(app.records().map(({ status }) => status), ["CANCELLED", "SENT"]);
});

test("啟動重試與跨入每日同步時間重疊時，等待每日同步完成再查證", async (t) => {
  const app = fixture(t, { initial: "2026-12-14T19:59:40Z" });
  let finishDaily;
  const daily = new Promise((resolve) => { finishDaily = resolve; });
  const calls = [];
  t.mock.method(console, "error", () => {});
  const lifecycle = startReminderSynchronization(app.scheduler, policy, async (_range, startup) => {
    calls.push(startup);
    if (calls.length === 1) return { complete: false, retryable: true };
    if (!startup) await daily;
    return { complete: true, retryable: false };
  }, app.time.clock);
  t.after(() => lifecycle.stop());
  await lifecycle.ready;
  await app.time.advanceTo("2026-12-14T20:00:00Z");
  await app.time.advanceTo("2026-12-14T20:00:10Z");
  const duringDaily = [...calls];
  finishDaily();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(duringDaily, [true, false]);
  assert.deepEqual(calls, [true, false, true]);
});

test("完整分頁前不校正。完成後以 events.get 區分移出範圍、已刪除及缺少存取權", async (t) => {
  const app = fixture(t);
  const deleted = { ...event, eventId: "deleted" };
  const inaccessible = { ...event, eventId: "inaccessible" };
  const outside = { ...event, eventId: "outside", startTime: "2026-12-25T15:00:00+08:00", endTime: "2026-12-25T16:00:00+08:00" };
  app.sync.syncEvent(deleted);
  app.sync.syncEvent(inaccessible);
  app.sync.syncEvent(outside);
  const first = { ...event, eventId: "page-a" };
  const last = { ...event, eventId: "page-b" };
  let pageFailure = true;
  const list = t.mock.fn(async ({ pageToken }) => {
    if (!pageToken) return { data: { items: [googleEvent(first)], nextPageToken: "page-2" } };
    if (pageFailure) throw { response: { status: 503 } };
    return { data: { items: [googleEvent(last)] } };
  });
  const get = t.mock.fn(async ({ eventId }) => {
    if (eventId === outside.eventId) return { data: googleEvent(outside) };
    if (eventId === deleted.eventId) throw { response: { status: 410 } };
    throw { response: { status: 403 } };
  });
  const calendar = new CalendarService(new GoogleCalendarClient({ list, get }), event.calendarId);
  await assert.rejects(app.sync.syncRange(calendar, rangeFor(app)), { code: "API", retryable: true });
  assert.equal(get.mock.callCount(), 0);
  assert.equal(app.records().length, 6);
  assert.ok(app.records().every(({ status }) => status === "PENDING"));

  pageFailure = false;
  assert.equal((await app.sync.syncRange(calendar, rangeFor(app))).complete, false);
  assert.equal(app.records().length, 10);
  assert.equal(app.time.count(), 8);
  const statuses = (id) => app.records().filter((record) => record.event_id === id).map((record) => record.status);
  assert.deepEqual(statuses("deleted"), ["CANCELLED", "CANCELLED"]);
  for (const id of ["outside", "inaccessible", "page-a", "page-b"]) {
    assert.deepEqual(statuses(id), ["PENDING", "PENDING"]);
  }
  assert.deepEqual(list.mock.calls.map(({ arguments: [params] }) => params.pageToken),
    [undefined, "page-2", undefined, "page-2"]);
});

test("改期時依新絕對時間建立排程，保留已發送的歷史及未過期的範圍外事件", async (t) => {
  const app = fixture(t);
  app.sync.syncEvent(event);
  await app.time.advanceTo(before);
  const moved = { ...event, startTime: "2026-12-28T07:00:00.000Z", endTime: "2026-12-28T08:00:00.000Z" };
  await app.sync.syncRange(fakeCalendar([], async () => moved), rangeFor(app));
  assert.deepEqual(app.records().map(({ status }) => status), ["SENT", "CANCELLED", "PENDING", "PENDING"]);
  assert.equal(app.time.count(), 2);
  // If a confirmed change is reversed, the previously cancelled unsent key can safely be used again.
  app.sync.syncEvent(event);
  assert.deepEqual(app.records().map(({ status }) => status), ["SENT", "PENDING", "CANCELLED", "CANCELLED"]);
  assert.equal(app.time.count(), 1);
  assert.equal(app.send.mock.callCount(), 1);
});

test("發送前發現改期會取消舊提醒、重新同步，並以最新名稱及 Discord 頻道通知", async (t) => {
  const moved = { ...event, title: "改期的 paper", channelId: "345678901234567890",
    startTime: "2026-12-15T07:20:00Z", endTime: "2026-12-15T08:20:00Z" };
  const app = fixture(t, { load: async () => moved });
  app.sync.syncEvent(event);
  await app.time.advanceTo(before);
  assert.equal(app.send.mock.callCount(), 0);
  assert.deepEqual(app.records().map(({ status, error_code }) => [status, error_code]),
    [["CANCELLED", "EVENT_CHANGED"], ["CANCELLED", "EVENT_CHANGED"], ["PENDING", null], ["PENDING", null]]);
  await app.time.advanceTo("2026-12-15T07:10:00Z");
  assert.match(app.send.mock.calls[0].arguments[0].content, /改期的 paper.*下午三點二十分/);
  assert.deepEqual(app.fetch.mock.calls[0].arguments, [moved.channelId]);
});

test("事件時間相同、只有名稱或頻道更新時保留既有 job 並發往最新頻道", async (t) => {
  const updated = { ...event, title: "更新的 paper", channelId: "345678901234567890" };
  const app = fixture(t, { load: async () => updated });
  const old = app.sync.syncEvent(event);
  await app.sync.syncRange(fakeCalendar([updated]), rangeFor(app));
  assert.deepEqual(app.sync.syncEvent(updated), old);
  assert.equal(app.time.count(), 2);
  await app.time.advanceTo(before);
  assert.match(app.send.mock.calls[0].arguments[0].content, /更新的 paper/);
  assert.deepEqual(app.fetch.mock.calls[0].arguments, [updated.channelId]);
});

test("發送前的 404 先確認日曆仍可讀，存取失敗時保留另一筆提醒", async (t) => {
  const list = t.mock.fn(async () => { throw { response: { status: 404 } }; });
  const get = async () => { throw { response: { status: 404 } }; };
  const calendar = new CalendarService(new GoogleCalendarClient({ list, get }), event.calendarId);
  const app = fixture(t, { load: (_calendarId, eventId) => calendar.getEvent(eventId, true) });
  app.sync.syncEvent(event);
  await app.time.advanceTo(before);
  assert.equal(list.mock.callCount(), 1);
  assert.equal(app.send.mock.callCount(), 0);
  assert.deepEqual(app.records().map(({ status }) => status), ["FAILED", "PENDING"]);
});

test("並行 range 同步共用查詢，較舊清單不會覆蓋同時進來的單筆同步", async (t) => {
  const app = fixture(t);
  let resolveList;
  const listEvents = t.mock.fn(() => new Promise((resolve) => { resolveList = resolve; }));
  const calendar = { ...fakeCalendar(), listEvents };
  const first = app.sync.syncRange(calendar, rangeFor(app));
  const duplicate = app.sync.syncRange(calendar, rangeFor(app));
  assert.equal(first, duplicate);
  await Promise.resolve();
  const changed = { ...event, startTime: "2026-12-15T07:20:00Z", endTime: "2026-12-15T08:20:00Z" };
  app.sync.syncEvent(changed);
  resolveList([event]);
  await Promise.all([first, duplicate]);
  assert.equal(listEvents.mock.callCount(), 1);
  assert.equal(app.time.count(), 2);
  assert.deepEqual(app.records().map(({ event_start_time }) => event_start_time),
    ["2026-12-15T07:20:00.000Z", "2026-12-15T07:20:00.000Z"]);
});

test("暫時註冊失敗只重試該提醒一次，Calendar 只寫一次", async (t) => {
  const app = confirmationFixture(t, { registrationFailures: 1 });
  const result = await app.workflow.handleButton(app.button, zone);
  assert.equal(result.type, "event_created");
  assert.equal(app.repository.get(app.ready.id).status, "COMPLETED");
  assert.equal(app.schedule.mock.calls.filter((call) => call.arguments[1] === Date.parse(before)).length, 2);
  assert.equal(app.schedule.mock.calls.filter((call) => call.arguments[1] === Date.parse(startTime)).length, 1);
  assert.equal(app.createEvent.mock.callCount(), 1);
  assert.equal(app.time.count(), 2);
});
