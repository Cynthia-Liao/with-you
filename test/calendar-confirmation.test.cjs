const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { ChannelType, Client, Events } = require("discord.js");
const { google } = require("googleapis");
const { CalendarService } = require("../dist/calendar/calendar-service");
const { GoogleCalendarClient } = require("../dist/calendar/google-calendar-client");
const { allowsEventWrites } = require("../dist/calendar/oauth");
const { registerInteractionListener, registerMessageListener } = require("../dist/discord/client");
const { readConfirmationButton } = require("../dist/discord/confirmation-buttons");
const { LlmParser } = require("../dist/llm/parser");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { ConfirmationWorkflow } = require("../dist/query/confirmation-workflow");
const { CreateEventWorkflow } = require("../dist/query/create-workflow");
const { createInteractionHandler, createMessageHandler } = require("../dist/query/message-handler");
const { setupCalendarHandlers } = require("../dist/query/setup");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");

const now = "2026-12-14T04:00:00.000Z";
const zone = "Asia/Taipei";
const owner = { userId: "123456789012345678", channelId: "test-channel" };
const range = { start: "2026-12-15T07:00:00.000Z", end: "2026-12-15T09:00:00.000Z" };
const title = "[T06 TEST] 讀 paper";
const calendarId = "test-calendar";
const source = { createdBy: "discord-scheduler", eventType: "event", channelId: owner.channelId };
const exact = {
  intent: "create_event", relationship: "new", dateText: "明天",
  fields: { title, startTime: "15:00", endTime: "17:00" },
};
const message = (text) => ({ ...owner, receivedAt: now, text, messageId: "test-message" });
const apiError = (status) => Object.assign(new Error("mock private API failure"), { response: { status } });

function fixture(t, { databasePath = ":memory:", writeAuthorized = true } = {}) {
  const stored = new Map();
  let milliseconds = Date.parse(now);
  let busy = [];
  let busyError;
  let onGet;
  let onInsert;
  let beforeBusy;
  const list = t.mock.fn(async () => ({ data: { items: [...stored.values()] } }));
  const query = t.mock.fn(async () => {
    if (beforeBusy) await beforeBusy();
    if (busyError) throw busyError;
    return { data: { calendars: { [calendarId]: { busy } } } };
  });
  const insert = t.mock.fn(async ({ requestBody }, options) => {
    const event = { ...requestBody, updated: now };
    if (onInsert) return onInsert(event, options);
    stored.set(event.id, event);
    return { data: event };
  });
  const get = t.mock.fn(async ({ eventId }) => {
    if (onGet) return onGet(eventId);
    if (!stored.has(eventId)) throw apiError(404);
    return { data: stored.get(eventId) };
  });
  const calendar = new CalendarService(new GoogleCalendarClient({ list, get, insert }, { query }, writeAuthorized), calendarId);

  function connect() {
    const database = new DatabaseClient(databasePath);
    t.after(() => database.close());
    const repository = new PendingActionRepository(database);
    const pending = new PendingActionWorkflow(repository, () => new Date(milliseconds));
    const drafts = new CreateEventWorkflow(calendar, pending);
    const confirmation = new ConfirmationWorkflow(owner.userId, repository, pending, async () => calendar, drafts);
    const workflow = new WorkflowManager(calendar, drafts, confirmation);
    const current = () => repository.findActive(owner.userId);
    const run = (parsed, text = "", active = current()) =>
      workflow.handleParsed(parsed, zone, { message: message(text), active });
    const button = (draft, operation = "confirm", user = owner) => workflow.handleButton({
      actionId: draft.actionId, version: draft.version, operation, ...user,
    }, zone);
    return { database, repository, pending, drafts, confirmation, workflow, current, run, button };
  }
  return {
    ...connect(), connect, insert, get, query, list, calendar, stored,
    busy(value) { busy = value; },
    busyError(value) { busyError = value; },
    beforeBusy(callback) { beforeBusy = callback; },
    onGet(callback) { onGet = callback; },
    onInsert(callback) { onInsert = callback; },
    advance(value) { milliseconds += value; },
  };
}

const confirm = { intent: "confirm_draft", relationship: "current", dateText: "", fields: {} };

function buttonInteraction(customId, notify, user = owner) {
  return {
    customId, isButton: () => true, channel: { type: ChannelType.GuildText }, channelId: user.channelId,
    user: { id: user.userId, bot: false }, deferred: false,
    async deferReply() { this.deferred = true; },
    async editReply(part) { await notify(part); },
  };
}

test("完整草稿經 Discord 顯示兩個版本化按鈕，按鈕確認跳過 Parser", async (t) => {
  const app = fixture(t);
  const generateJson = t.mock.fn(async () => ({ intent: exact.intent, dateText: exact.dateText, fields: exact.fields }));
  const generator = new ResponseGenerator();
  const handler = createMessageHandler(zone, new LlmParser({ generateJson }, "mock"), app.workflow, generator, app.repository);
  const discord = new Client({ intents: [] });
  registerMessageListener(discord, owner.userId, handler);
  registerInteractionListener(discord, owner.userId, createInteractionHandler(zone, app.workflow, generator));
  const [onMessage] = discord.listeners(Events.MessageCreate);
  const [onInteraction] = discord.listeners(Events.InteractionCreate);
  const send = t.mock.fn(async () => {});
  await onMessage({
    author: { id: owner.userId, bot: false }, channel: { type: ChannelType.GuildText, send },
    channelId: owner.channelId, createdAt: new Date(now), id: "message",
    content: `幫我安排明天 15:00 到 17:00 ${title}`,
  });
  const [part] = send.mock.calls[0].arguments;
  assert.match(part.content, /明天下午三點到五點/);
  const [{ components }] = part.components.map((row) => row.toJSON());
  assert.deepEqual(components.map((button) => button.label), ["確認新增", "取消操作"]);
  const active = app.current();
  assert.deepEqual(components.map((button) => readConfirmationButton(button.custom_id)), [
    { actionId: active.id, version: active.version, operation: "confirm" },
    { actionId: active.id, version: active.version, operation: "cancel" },
  ]);
  const unauthorized = buttonInteraction(components[0].custom_id, send, { ...owner, userId: "wrong" });
  await onInteraction(unauthorized);
  assert.equal(unauthorized.deferred, false);
  assert.equal(app.insert.mock.callCount(), 0);
  const authorized = buttonInteraction(components[0].custom_id, send);
  await onInteraction(authorized);
  assert.equal(authorized.deferred, true);
  assert.match(send.mock.calls[1].arguments[0].content, /已新增/);
  assert.doesNotMatch(send.mock.calls[1].arguments[0].content, /提醒/);
  assert.equal(generateJson.mock.callCount(), 1);
  assert.equal(app.insert.mock.callCount(), 1);
});

for (const words of ["就這個吧", "幫我記到行事曆"]) {
  test(`自然語言「${words}」走共用確認，保存 Google metadata 且一般查詢可讀回`, async (t) => {
    const app = fixture(t);
    const draft = await app.run(exact);
    const parse = t.mock.fn(async () => ({ intent: "confirm_draft", dateText: "" }));
    const notify = t.mock.fn(async () => {});
    const handler = createMessageHandler(zone, new LlmParser({ generateJson: parse }, "mock"),
      app.workflow, new ResponseGenerator(), app.repository);
    await handler(message(words), notify);
    const [payload, options] = app.insert.mock.calls[0].arguments;
    assert.equal(options.retry, false);
    const { requestBody } = payload;
    assert.match(requestBody.id, /^[0-9a-v]{32}$/);
    assert.deepEqual(requestBody.extendedProperties.private, source);
    const completed = app.repository.get(draft.actionId);
    assert.equal(completed.status, "COMPLETED");
    assert.equal(completed.finishedAt, now);
    assert.equal(completed.expiresAt, null);
    assert.deepEqual(completed.executionResult, { eventId: requestBody.id, calendarId, outcome: "created" });
    assert.equal(app.current(), undefined);
    const result = await app.run({ intent: "query_events", range });
    assert.equal(result.events[0].eventId, requestBody.id);
    assert.equal(result.events[0].title, title);
    assert.match(notify.mock.calls[0].arguments[0], /已新增/);
  });
}

test("並行的按鈕與自然語言確認、以及重複點擊僅送出一次 insert", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  const active = app.current();
  app.onInsert(async (event) => {
    const executing = app.repository.get(draft.actionId);
    assert.equal(executing.status, "EXECUTING");
    assert.deepEqual(executing.executionResult, { eventId: event.id, calendarId, phase: "dispatched" });
    app.stored.set(event.id, event);
    return { data: event };
  });
  const results = await Promise.all([app.button(draft), app.button(draft), app.run(confirm, "確認", active)]);
  assert.equal(results.filter(({ type }) => type === "event_created").length, 1);
  assert.equal(app.insert.mock.callCount(), 1);
  assert.equal((await app.button(draft)).reason, "already_completed");
});

test("舊版本、錯誤頻道與使用者、逾時、取消均無法新增", async (t) => {
  const app = fixture(t);
  const old = await app.run(exact);
  const revised = await app.run({ intent: "update_draft", relationship: "current", dateText: "", fields: { title: "更新" } });
  assert.equal((await app.button(old)).reason, "invalid");
  assert.equal((await app.button(revised, "confirm", { ...owner, userId: "wrong" })).reason, "invalid");
  assert.equal((await app.button(revised, "confirm", { ...owner, channelId: "wrong" })).reason, "invalid");
  assert.equal((await app.button(revised, "cancel")).reason, "cancelled");
  assert.equal(app.repository.get(revised.actionId).status, "CANCELLED");
  assert.equal((await app.button(revised)).reason, "invalid");
  const expiring = await app.run(exact);
  app.advance(300_000);
  assert.equal((await app.button(expiring)).reason, "invalid");
  app.pending.expireDue();
  assert.equal((await app.button(expiring)).reason, "invalid");
  assert.equal(app.insert.mock.callCount(), 0);
});

test("模型誤判否定、混合修改、舊版或尚未顯示的未來版本皆無法確認", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  for (const text of ["不要確認", "確認，但先改成四點", "確認，版本 1", `確認，版本 ${draft.version + 1}`]) {
    assert.equal((await app.run(confirm, text)).reason, "invalid");
  }
  const sampled = app.current();
  await app.run({ intent: "update_draft", relationship: "current", dateText: "", fields: { title: "更新" } });
  assert.equal((await app.run(confirm, "確認", sampled)).reason, "invalid");
  assert.equal(app.insert.mock.callCount(), 0);
});

test("早於最新新增摘要的文字確認無法授權寫入", async (t) => {
  const app = fixture(t);
  await app.run(exact);
  app.advance(1_000);
  const update = { intent: "update_draft", dateText: "", fields: { title: "新版行程" }, relationship: "current" };
  const latest = await app.run(update);
  assert.equal(latest.type, "draft_ready");
  assert.equal((await app.run(confirm, "確認新增")).reason, "invalid");
  assert.equal(app.insert.mock.callCount(), 0);
  assert.equal((await app.button(latest)).type, "event_created");
  assert.equal(app.insert.mock.callCount(), 1);
});

test("最新草稿若缺少欄位或仍有歧義，確認不進行外部操作", async (t) => {
  const app = fixture(t);
  for (const payload of [{}, {
    title, startTime: range.start, endTime: range.end, pendingClarification: { kind: "start_change" },
  }]) {
    const collecting = app.pending.create(owner, { actionType: "create", payload });
    const waiting = app.pending.update(collecting, { actionType: "create", payload }, "AWAITING_CONFIRMATION");
    assert.equal((await app.button({ actionId: waiting.id, version: waiting.version })).reason, "invalid");
    app.pending.cancel(waiting);
  }
  assert.equal(app.query.mock.callCount(), 0);
  assert.equal(app.insert.mock.callCount(), 0);
});

test("新增前的新衝突會撤銷確認、搜尋候選並要求再次確認", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  app.busy([range]);
  const conflict = await app.button(draft);
  assert.equal(conflict.type, "draft_slots");
  assert.deepEqual(conflict.conflict, range);
  assert.equal(app.current().status, "AWAITING_SELECTION");
  assert.equal(app.insert.mock.callCount(), 0);
  assert.equal((await app.button(draft)).reason, "invalid");
  const next = await app.run({ intent: "select_slot", relationship: "current", dateText: "", fields: { startTime: "17:00" } });
  assert.equal(next.type, "draft_ready");
  assert.equal(app.insert.mock.callCount(), 0);
  assert.equal((await app.button(next)).type, "event_created");
  assert.equal(app.insert.mock.callCount(), 1);
});

test("最終查詢失敗、或在檢查期間取消時，不會送出 insert", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  app.busyError(apiError(503));
  assert.deepEqual(await app.button(draft), { type: "error", source: "calendar" });
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  app.busyError(undefined);
  let release;
  app.beforeBusy(() => new Promise((resolve) => { release = resolve; }));
  const confirmation = app.button(draft);
  await new Promise(setImmediate);
  assert.equal((await app.button(draft, "cancel")).reason, "cancelled");
  release();
  assert.equal((await confirmation).reason, "invalid");
  assert.equal(app.insert.mock.callCount(), 0);
});

test("API 明確拒絕寫入，保留 FAILED 與安全錯誤代碼", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  app.onInsert(() => { throw apiError(400); });
  assert.deepEqual(await app.button(draft), { type: "event_write_failed", authorization: false });
  const failed = app.repository.get(draft.actionId);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.executionResult.errorCode, "WRITE_REJECTED");
  assert.equal(app.get.mock.callCount(), 0);
  assert.equal(app.current(), undefined);
});

test("舊唯讀 Token 可查詢，寫入需重新授權", async (t) => {
  const oldScope = "https://www.googleapis.com/auth/calendar.readonly";
  assert.equal(allowsEventWrites(oldScope), false);
  assert.equal(allowsEventWrites("https://www.googleapis.com/auth/calendar.events"), true);
  const app = fixture(t, { writeAuthorized: allowsEventWrites(oldScope) });
  const draft = await app.run(exact);
  assert.equal((await app.run({ intent: "query_events", range })).type, "query_result");
  const response = await app.button(draft);
  assert.deepEqual(response, { type: "event_write_failed", authorization: true });
  assert.match(await new ResponseGenerator().generate(response), /calendar:authorize/);
  assert.equal(app.repository.get(draft.actionId).executionResult.errorCode, "AUTH_REJECTED");
  assert.equal(app.insert.mock.callCount(), 0);
});

for (const failure of [new Error("mock lost response"), apiError(409), apiError(503)]) {
  test("寫入結果不明或 ID 已存在時，用同一個 ID 讀回並核對原始事件", async (t) => {
    const app = fixture(t);
    const draft = await app.run(exact);
    app.onInsert((event) => {
      app.stored.set(event.id, event);
      throw failure;
    });
    assert.equal((await app.button(draft)).type, "event_created");
    assert.equal(app.insert.mock.callCount(), 1);
    const [{ requestBody }] = app.insert.mock.calls[0].arguments;
    assert.equal(app.get.mock.calls[0].arguments[0].eventId, requestBody.id);
    assert.equal(app.repository.get(draft.actionId).status, "COMPLETED");
  });
}

test("重啟查證不重送，404、錯誤與歸屬不符時保留 EXECUTING", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t06-confirm-test-"));
  const app = fixture(t, { databasePath: join(directory, "test.sqlite") });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const draft = await app.run(exact);
  let candidate;
  app.onInsert((event) => {
    candidate = event;
    throw new Error("reply lost");
  });
  assert.equal((await app.button(draft)).reason, "unknown");
  app.database.close();
  const restarted = app.connect();
  app.advance(3_600_000);
  assert.deepEqual(restarted.pending.expireDue(), []);
  await restarted.confirmation.recover(); // 404
  const unresolved = restarted.current();
  assert.equal(unresolved.status, "EXECUTING");
  app.onGet(() => { throw apiError(503); });
  await restarted.confirmation.recover();
  assert.deepEqual(restarted.current(), unresolved);
  app.onGet(() => ({ data: { ...candidate, extendedProperties: { private: { ...source, channelId: "wrong" } } } }));
  await restarted.confirmation.recover();
  assert.deepEqual(restarted.current(), unresolved);
  app.onGet(() => ({ data: { ...candidate, summary: "wrong title" } }));
  await restarted.confirmation.recover();
  assert.deepEqual(restarted.current(), unresolved);
  app.onGet(() => ({ data: candidate }));
  await restarted.confirmation.recover();
  assert.equal(restarted.repository.get(draft.actionId).status, "COMPLETED");
  assert.equal(app.insert.mock.callCount(), 1);
  restarted.database.close();
});

test("重啟確認請求從未發出時，記錄明確失敗並釋放操作", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  const id = draft.actionId.replaceAll("-", "");
  app.pending.beginExecution(app.current(), { phase: "prepared", calendarId, eventId: id });
  await app.confirmation.recover();
  assert.equal(app.repository.get(draft.actionId).executionResult.errorCode, "NOT_DISPATCHED");
  assert.equal(app.repository.get(draft.actionId).status, "FAILED");
  assert.equal(app.insert.mock.callCount(), 0);
  assert.equal(app.get.mock.callCount(), 0);
});

test("啟動組裝可在沒有 Gemini 時查證 EXECUTING，並沿用原 Calendar 與事件 ID", async (t) => {
  const app = fixture(t);
  const draft = await app.run(exact);
  const eventId = draft.actionId.replaceAll("-", "");
  const claimed = app.pending.beginExecution(app.current(), { phase: "prepared", calendarId, eventId });
  app.pending.recordExecution(claimed, { phase: "dispatched", calendarId, eventId });
  const directory = mkdtempSync(join(tmpdir(), "t06-credentials-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const credentialsPath = join(directory, "credentials.json");
  const tokenPath = join(directory, "token.json");
  writeFileSync(credentialsPath, JSON.stringify({ installed: { client_id: "mock-client", client_secret: "mock-secret" } }));
  writeFileSync(tokenPath, JSON.stringify({ refresh_token: "mock-token", scope: "https://www.googleapis.com/auth/calendar.events" }));
  const get = t.mock.fn(async () => ({ data: {
    id: eventId, summary: title, start: { dateTime: range.start }, end: { dateTime: range.end }, updated: now,
    extendedProperties: { private: source },
  } }));
  const insert = t.mock.fn();
  t.mock.method(google, "calendar", () => ({ events: { get, insert }, freebusy: {} }));

  const handlers = await setupCalendarHandlers(undefined, {
    GOOGLE_CALENDAR_ID: calendarId, GOOGLE_CALENDAR_CREDENTIALS_PATH: credentialsPath, GOOGLE_CALENDAR_TOKEN_PATH: tokenPath,
  }, { repository: app.repository, workflow: app.pending, allowedUserId: owner.userId });
  assert.equal(handlers.handleMessage, undefined);
  await handlers.recover();
  assert.deepEqual(get.mock.calls[0].arguments, [{ calendarId, eventId, timeZone: "UTC" }]);
  assert.equal(app.repository.get(draft.actionId).status, "COMPLETED");
  assert.equal(insert.mock.callCount(), 0);
});

test("同頻道的新操作提示只要求處理當前草稿", async (t) => {
  const app = fixture(t);
  await app.run(exact);
  const response = await app.run(exact);
  const reply = await new ResponseGenerator().generate(response);
  assert.match(reply, /請先處理或取消/);
  assert.doesNotMatch(reply, /回到/);
});

test("Calendar Service 驗證時間、ID 與必要欄位，再建立事件", async (t) => {
  const app = fixture(t);
  const input = { title, startTime: range.start, endTime: range.end, channelId: owner.channelId, eventId: "a1234" };
  for (const invalid of [
    { eventId: "a-b" }, { title: " " }, { channelId: "" }, { endTime: range.start },
  ]) {
    await assert.rejects(app.calendar.createEvent({ ...input, ...invalid }), { code: "RANGE" });
  }
  assert.equal(app.insert.mock.callCount(), 0);
  assert.equal(await app.calendar.getEvent("missing-id"), null);
});
