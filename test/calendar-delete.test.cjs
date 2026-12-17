const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Client, ChannelType, Events } = require("discord.js");
const { CalendarService } = require("../dist/calendar/calendar-service");
const { GoogleCalendarClient } = require("../dist/calendar/google-calendar-client");
const { registerInteractionListener, registerMessageListener } = require("../dist/discord/client");
const { confirmationButtons, readConfirmationButton } = require("../dist/discord/confirmation-buttons");
const { LlmParser } = require("../dist/llm/parser");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { ActionSwitchWorkflow } = require("../dist/query/action-switch-workflow");
const { ConfirmationWorkflow } = require("../dist/query/confirmation-workflow");
const { CreateEventWorkflow } = require("../dist/query/create-workflow");
const { DeleteEventWorkflow } = require("../dist/query/delete-workflow");
const { createInteractionHandler, createMessageHandler } = require("../dist/query/message-handler");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { ReminderService } = require("../dist/reminder/service");
const { ReminderSync } = require("../dist/reminder/sync");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");
const { ReminderRepository } = require("../dist/storage/reminder-repository");

const owner = { userId: "123456789012345678", channelId: "234567890123456789" };
const calendarId = "t09-test-calendar";
const zone = "Asia/Taipei";
const now = "2026-12-14T04:00:00.000Z";
const tomorrow = { start: "2026-12-14T16:00:00.000Z", end: "2026-12-15T16:00:00.000Z" };
const standardRange = { start: "2026-12-13T16:00:00.000Z", end: "2026-12-21T16:00:00.000Z" };
const eventId = "t09-target";
const otherId = "t09-other";
const etag = '"mock-v1"';
const command = (intent, fields = {}, dateText = "") => ({
  intent, fields, dateText, relationship: ["delete_event", "create_event"].includes(intent) ? "new" : "current",
});
const remove = command("delete_event", { keyword: "Paper" });
const confirm = command("confirm_draft");
const create = command("create_event", { title: "讀書", startTime: "15:00", endTime: "16:00" }, "明天");

function event(id = eventId, title = "讀 Paper", start = "2026-12-15T07:00:00.000Z") {
  const end = new Date(Date.parse(start) + 60 * 60_000).toISOString();
  return { id, summary: title, start: { dateTime: start }, end: { dateTime: end }, updated: now, etag };
}

function botEvent(id) {
  return { ...event(id, id), extendedProperties: { private: {
    createdBy: "discord-scheduler", eventType: "event", channelId: owner.channelId,
  } } };
}

function apiError(status) {
  return Object.assign(new Error("Mock Google API error"), { response: { status } });
}

function fixture(t, { path = ":memory:", writeAuthorized = true } = {}) {
  const events = new Map();
  const generator = new ResponseGenerator();
  let time = Date.parse(now);
  let listOverride;
  let getOverride;
  let deleteOverride;
  const list = t.mock.fn(async (params) => {
    if (listOverride) return listOverride(params);
    return { data: { accessRole: "owner", items: [...events.values()] } };
  });
  const getStored = (id) => {
    if (!events.has(id)) throw apiError(404);
    return { data: events.get(id) };
  };
  const get = t.mock.fn(async ({ eventId: id }) => getOverride ? getOverride(id) : getStored(id));
  const deleteStored = ({ eventId: id }, options) => {
    if (!events.has(id)) throw apiError(410);
    if (options.headers["If-Match"] !== events.get(id).etag) throw apiError(412);
    events.delete(id);
    return { data: undefined };
  };
  const deleteEvent = t.mock.fn(async (params, options) =>
    deleteOverride ? deleteOverride(params, options) : deleteStored(params, options));
  const busy = { query: async () => ({ data: { calendars: { [calendarId]: { busy: [] } } } }) };
  const calendar = new CalendarService(new GoogleCalendarClient({ list, get, delete: deleteEvent }, busy, writeAuthorized), calendarId);

  function connect() {
    const db = new DatabaseClient(path);
    t.after(() => db.close());
    const repository = new PendingActionRepository(db);
    const reminders = new ReminderRepository(db);
    const jobs = new Map();
    const scheduler = {
      has: (key) => jobs.has(key),
      schedule: (key, at, run) => jobs.set(key, { at, run }),
      cancel: (key) => jobs.delete(key),
    };
    const sendReminder = t.mock.fn(async () => {});
    const reminderService = new ReminderService(reminders, (_calendar, id) => calendar.getEvent(id, true),
      generator, sendReminder, zone, () => time);
    const sync = new ReminderSync(reminders, scheduler, reminderService, () => time);
    const pending = new PendingActionWorkflow(repository, () => new Date(time));
    const drafts = new CreateEventWorkflow(calendar, pending);
    const deletes = new DeleteEventWorkflow(async () => calendar, pending, repository, sync);
    const switching = new ActionSwitchWorkflow(owner.userId, pending, drafts, deletes);
    const confirmation = new ConfirmationWorkflow(owner.userId, repository, pending, async () => calendar, drafts, sync, deletes);
    const workflow = new WorkflowManager(calendar, drafts, confirmation, deletes, switching);
    const current = () => repository.findActive(owner.userId);
    const message = (text) => ({ ...owner, text, receivedAt: new Date(time).toISOString(), messageId: "test" });
    const run = (parsed, text, active = current()) => workflow.handleParsed(parsed, zone, { message: message(text), active });
    const button = (shown, operation = "confirm", identity = owner) => {
      const controls = shown.controls ?? { actionId: shown.actionId, version: shown.version };
      return workflow.handleButton({ ...controls, ...identity, operation }, zone);
    };
    const records = () => db.all("SELECT * FROM reminders ORDER BY calendar_id, event_id, scheduled_at");
    const schedule = async (source) => {
      events.set(source.id, source);
      const normalized = await calendar.getEvent(source.id);
      sync.syncEvent(normalized);
    };
    return { db, repository, current, pending, reminders, sync, jobs, records, schedule, message, sendReminder,
      confirmation, workflow, run, button };
  }

  return { ...connect(), connect, events, generator, calendar, list, get, deleteEvent, deleteStored, getStored,
    listOverride(fn) { listOverride = fn; },
    getOverride(fn) { getOverride = fn; },
    deleteOverride(fn) { deleteOverride = fn; },
    advance(ms) { time += ms; },
  };
}

test("預設查今天至第七天，無結果保留關鍵字，明確指定日期會取代預設", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event(eventId, "Paper", "2026-12-22T03:00:00.000Z"));
  const result = await app.run(remove, "把 Paper 刪掉");
  assert.equal(result.type, "delete_empty");
  assert.deepEqual(result.range, standardRange);
  assert.equal(app.list.mock.callCount(), 1);
  assert.equal(app.list.mock.calls[0].arguments[0].timeMin, standardRange.start);
  assert.equal(app.current().status, "COLLECTING");
  assert.equal(app.current().payload.searchKeyword, "Paper");
  assert.match(await app.generator.generate(result), /沒有符合.*其他日期或關鍵字/);
  const ready = await app.run(command("update_delete", {}, "2026-12-22"), "改查 2026-12-22");
  assert.equal(ready.type, "delete_ready");
  assert.equal(ready.event.eventId, eventId);
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  assert.deepEqual(app.current().payload.searchTimeRange, { start: "2026-12-21T16:00:00.000Z", end: "2026-12-22T16:00:00.000Z" });
});

test("多輪補充缺少的日期，保留已提供時段；指定時段交給 Calendar 搜尋", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  assert.equal((await app.run(command("delete_event", { keyword: "Paper", startTime: "15:00", endTime: "16:00" }),
    "刪掉 15:00 到 16:00 的 Paper")).type, "draft_clarification");
  assert.equal(app.list.mock.callCount(), 0);
  const ready = await app.run(command("update_delete", {}, "明天"), "明天");
  assert.equal(ready.type, "delete_ready");
  assert.deepEqual(app.current().payload.searchTimeRange, { start: "2026-12-15T07:00:00.000Z", end: "2026-12-15T08:00:00.000Z" });
  assert.equal(app.deleteEvent.mock.callCount(), 0);
});

test("使用者指定跨日的時段，保留起訖日期並正規化為確切範圍", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event(eventId, "Paper", "2026-12-15T16:00:00.000Z"));
  const model = { intent: "delete_event", dateText: "明天",
    fields: { startTime: "23:00", endDateText: "後天", endTime: "01:00", keyword: "Paper" } };
  const parser = new LlmParser({ generateJson: async () => model }, "mock");
  const text = "刪除明天 23:00 到後天 01:00 的 Paper";
  const parsed = await parser.parse({ currentMessage: text, now, timezone: zone });
  assert.equal((await app.run(parsed, text)).type, "delete_ready");
  assert.deepEqual(app.current().payload.searchTimeRange, { start: "2026-12-15T15:00:00.000Z", end: "2026-12-15T17:00:00.000Z" });
});

test("分頁候選按時間排序，正規化關鍵字並以自然語言選唯一候選，選定後重新取得", async (t) => {
  const app = fixture(t);
  const earlier = event(otherId, "ｐａＰＥＲ 報告", "2026-12-15T06:00:00.000Z");
  const later = event(eventId, "PA PER 會議");
  app.events.set(eventId, later);
  app.events.set(otherId, earlier);
  app.listOverride((params) => ({ data: params.pageToken ? { items: [earlier] } : { items: [later], nextPageToken: "p2" } }));
  const candidates = await app.run(remove, "刪除 Paper");
  assert.equal(app.current().status, "AWAITING_SELECTION");
  assert.deepEqual(candidates.events.map(({ eventId }) => eventId), [otherId, eventId]);
  assert.deepEqual(app.list.mock.calls.map(({ arguments: [arg] }) => arg.pageToken), [undefined, "p2"]);
  assert.equal((await app.run(command("select_event", { keyword: "Paper" }), "選 Paper")).reason, "invalid_selection");
  const generateJson = t.mock.fn(async () => ({ intent: "select_event", fields: { selectionText: "第二個" }, dateText: "" }));
  const notify = t.mock.fn(async () => {});
  const handler = createMessageHandler(zone, new LlmParser({ generateJson }, "mock"), app.workflow, app.generator, app.repository);
  await handler(app.message("選第二個"), notify);
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  assert.equal(app.current().payload.targetEventId, eventId);
  assert.equal(app.get.mock.callCount(), 1);
  assert.equal(app.get.mock.calls[0].arguments[0].eventId, eventId);
  assert.match(notify.mock.calls[0].arguments[0], /PA PER 會議.*下午三點到四點/);
  assert.equal(app.deleteEvent.mock.callCount(), 0);
});

test("可用名稱或時間選擇候選；重新搜尋會使舊摘要與舊編號版本失效", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  app.events.set(otherId, event(otherId, "Paper 報告", "2026-12-15T06:00:00.000Z"));
  const candidates = await app.run(remove, "把 Paper 刪掉");
  const ready = await app.run(command("select_event", { startTime: "下午三點" }), "選下午三點的");
  assert.equal(ready.event.eventId, eventId);
  const reselected = await app.run(command("select_event", { selectionText: "第一筆" }), "改選第一筆");
  assert.equal(reselected.event.eventId, otherId);
  assert.ok(reselected.controls.version > ready.controls.version);
  const updated = await app.run(command("update_delete", { keyword: "報告" }), "改刪報告");
  assert.equal(updated.event.eventId, otherId);
  assert.ok(updated.controls.version > ready.controls.version);
  assert.equal(app.current().payload.candidateEvents, undefined);
  assert.equal((await app.button(ready)).reason, "invalid");
  assert.equal((await app.run(command("select_event", { selectionText: "第一個", versionText: `版本 ${candidates.version}` }),
    `第一個，版本 ${candidates.version}`)).reason, "stale");
  assert.equal(app.deleteEvent.mock.callCount(), 0);
});

test("自然語言確認可刪除手動事件；持久化目標、ETag、Calendar 與無提醒的清理結果", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "把 Paper 刪掉");
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  app.deleteOverride((params, options) => {
    const saved = app.current();
    assert.equal(saved.status, "EXECUTING");
    assert.equal(saved.executionResult.etag, etag);
    assert.equal(saved.executionResult.eventId, eventId);
    return app.deleteStored(params, options);
  });
  const handler = createMessageHandler(zone, new LlmParser({ generateJson: async () => ({ intent: "confirm_draft", dateText: "" }) }, "mock"),
    app.workflow, app.generator, app.repository);
  const notify = t.mock.fn(async () => {});
  await handler(app.message("確認刪除"), notify);
  assert.match(notify.mock.calls[0].arguments[0], /^已刪除行程/);
  assert.deepEqual(app.deleteEvent.mock.calls[0].arguments, [
    { eventId, calendarId }, { headers: { "If-Match": etag }, retry: false },
  ]);
  const completed = app.repository.get(ready.controls.actionId);
  assert.equal(completed.status, "COMPLETED");
  assert.equal(completed.executionResult.outcome, "deleted");
  assert.equal(completed.executionResult.reminders.outcome, "COMPLETE");
  assert.equal(app.current(), undefined);
});

test("Discord 產生帶版本的刪除按鈕，拒絕未授權互動且按鈕確認跳過 Parser", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const generateJson = t.mock.fn(async () => ({ intent: "delete_event", dateText: "", fields: { keyword: "Paper" } }));
  const parser = new LlmParser({ generateJson }, "mock");
  const handler = createMessageHandler(zone, parser, app.workflow, app.generator, app.repository);
  const discord = new Client({ intents: [] });
  registerMessageListener(discord, owner.userId, handler);
  registerInteractionListener(discord, owner.userId, createInteractionHandler(zone, app.workflow, app.generator));
  const [onMessage] = discord.listeners(Events.MessageCreate);
  const [onInteraction] = discord.listeners(Events.InteractionCreate);
  const send = t.mock.fn(async () => {});
  const channel = { type: ChannelType.GuildText, send };
  await onMessage({ author: { id: owner.userId, bot: false }, channel, channelId: owner.channelId,
    createdAt: new Date(now), id: "message", content: "刪除 Paper" });
  const [{ components }] = send.mock.calls[0].arguments[0].components.map((row) => row.toJSON());
  assert.deepEqual(components.map(({ label }) => label), ["確認刪除", "取消操作"]);
  const interaction = (id) => ({ customId: components[0].custom_id, isButton: () => true, channel, channelId: owner.channelId,
    user: { id, bot: false }, async deferReply() {}, async editReply(part) { await send(part); } });
  await onInteraction(interaction("anonymous"));
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  await onInteraction(interaction(owner.userId));
  assert.match(send.mock.calls[1].arguments[0].content, /^已刪除行程/);
  assert.equal(generateJson.mock.callCount(), 1);
  assert.equal(app.deleteEvent.mock.callCount(), 1);
});

test("同一版按鈕與自然語言並行確認只送出一次 DELETE", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "刪掉 Paper");
  const waiting = app.current();
  let allowDelete;
  let dispatched;
  const entered = new Promise((resolve) => { dispatched = resolve; });
  app.deleteOverride(async (params, options) => {
    dispatched();
    await new Promise((resolve) => { allowDelete = resolve; });
    return app.deleteStored(params, options);
  });
  const pressing = app.button(ready);
  const speaking = app.run(confirm, "確認刪除", waiting);
  await entered;
  assert.equal((await app.button(ready)).reason, "unknown");
  assert.equal((await app.run(create, "新增明天 15:00 到 16:00 讀書")).type, "switch_executing");
  assert.equal(app.current().status, "EXECUTING");
  allowDelete();
  const results = await Promise.all([pressing, speaking]);
  assert.equal(results.filter(({ outcome }) => outcome === "deleted").length, 1);
  assert.equal(app.deleteEvent.mock.callCount(), 1);
});

test("拒絕錯誤頻道、使用者、過期確認及否定或附條件的自然語言；按鈕取消不發送 DELETE", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "刪掉 Paper");
  for (const text of ["不要確認刪除", "確認刪除，但換成明天", "確認新增", "確認刪除，版本 1"]) {
    assert.equal((await app.run(confirm, text)).reason, "invalid");
  }
  assert.equal((await app.button(ready, "confirm", { ...owner, channelId: "wrong" })).reason, "invalid");
  assert.equal((await app.button(ready, "confirm", { ...owner, userId: "wrong" })).reason, "invalid");
  assert.equal((await app.button(ready, "cancel")).reason, "cancelled");
  assert.equal(app.repository.get(ready.controls.actionId).status, "CANCELLED");
  const replacement = await app.run(remove, "刪掉 Paper");
  app.advance(5 * 60_000);
  assert.equal((await app.button(replacement)).reason, "invalid");
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  assert.equal(app.events.has(eventId), true);
});

test("自然語言取消遵守版本，正確取消刪除草稿且保留行程", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "刪掉 Paper");
  assert.equal((await app.run(command("cancel_draft", { versionText: "版本 1" }), "取消操作，版本 1")).reason, "stale");
  assert.equal((await app.run(command("cancel_draft"), "取消目前操作")).reason, "cancelled");
  assert.equal(app.repository.get(ready.controls.actionId).status, "CANCELLED");
  assert.equal(app.events.has(eventId), true);
  assert.equal(app.deleteEvent.mock.callCount(), 0);
});

test("全天、重複系列、重複實例、無 ETag 與批次請求皆不可刪除", async (t) => {
  const app = fixture(t);
  for (const [id, patch] of [
    ["all-day", { start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }],
    ["series", { recurrence: ["RRULE:FREQ=DAILY"] }],
    ["instance", { recurringEventId: "series" }],
    ["unversioned", { etag: undefined }],
  ]) app.events.set(id, { ...event(id), ...patch });
  const searched = await app.run(remove, "刪掉 Paper");
  assert.equal(searched.type, "delete_empty");
  for (const text of ["刪掉全部 Paper", "刪掉明天所有行程", "刪掉這個重複行程的 Paper", "批次刪除 Paper", "刪掉全天 Paper"]) {
    assert.equal((await app.run(remove, text)).reason, "unsupported");
  }
  assert.equal(app.list.mock.callCount(), 1);
  assert.equal(app.deleteEvent.mock.callCount(), 0);
});

test("若確認前事件改名改時，重新確認最新版，舊按鈕失效且 Calendar 尚未刪除", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "刪掉 Paper");
  app.events.set(eventId, { ...event(eventId, "變更後的名稱", "2026-12-15T09:00:00.000Z"), etag: '"mock-v2"' });
  const revised = await app.button(ready);
  assert.equal(revised.type, "delete_ready");
  assert.equal(revised.changed, true);
  assert.equal(revised.event.title, "變更後的名稱");
  assert.ok(revised.controls.version > ready.controls.version);
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  assert.equal((await app.button(ready)).reason, "invalid");
  assert.equal((await app.button(revised)).outcome, "deleted");
});

test("GET 之後外部更新時 If-Match 拒絕 DELETE 並提供新版摘要", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "刪掉 Paper");
  app.deleteOverride((params, options) => {
    app.events.set(eventId, { ...event(), summary: "更新後的 Paper", etag: '"new-etag"' });
    return app.deleteStored(params, options);
  });
  const revised = await app.button(ready);
  assert.equal(revised.changed, true);
  assert.equal(revised.event.etag, '"new-etag"');
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  assert.equal(app.events.has(eventId), true);
  assert.equal(app.deleteEvent.mock.callCount(), 1);
});

test("若事件已被外部刪除，回覆已不存在並取消其待發提醒", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  const ready = await app.run(remove, "刪掉 Paper");
  app.events.delete("Paper");
  const result = await app.button(ready);
  assert.equal(result.outcome, "already_absent");
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  assert.match(await app.generator.generate(result), /已不存在/);
  assert.equal(app.jobs.size, 0);
  assert.deepEqual(app.records().map(({ status }) => status), ["CANCELLED", "CANCELLED"]);
});

test("查詢失敗與零結果分開，權限錯誤及明確拒絕均不取消提醒", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  app.listOverride(() => { throw apiError(503); });
  assert.deepEqual(await app.run(remove, "刪掉 Paper"), { type: "error", source: "calendar" });
  app.listOverride(undefined);
  const ready = await app.run(command("update_delete", { keyword: "Paper" }), "找 Paper");
  app.getOverride(() => { throw apiError(403); });
  assert.deepEqual(await app.button(ready), { type: "error", source: "calendar" });
  app.getOverride(undefined);
  app.deleteOverride(() => { throw apiError(400); });
  assert.equal((await app.button(ready)).reason, "failed");
  assert.equal(app.repository.get(ready.controls.actionId).status, "FAILED");
  assert.equal(app.jobs.size, 2);
  assert.deepEqual(app.records().map(({ status }) => status), ["PENDING", "PENDING"]);
  assert.equal(app.events.has("Paper"), true);
});

test("刪除請求在日曆唯讀 OAuth 權限下明確失敗", async (t) => {
  const app = fixture(t, { writeAuthorized: false });
  app.events.set(eventId, event());
  const ready = await app.run(remove, "把 Paper 刪掉");
  assert.equal((await app.button(ready)).reason, "authorization");
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  assert.equal(app.repository.get(ready.controls.actionId).status, "FAILED");
});

test("DELETE 傳輸中斷後以同一個 ID 查證已不存在，回覆未歸因並清理提醒", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  const ready = await app.run(remove, "刪掉 Paper");
  app.deleteOverride(({ eventId }) => {
    app.events.delete(eventId);
    throw new Error("disconnected");
  });
  const result = await app.button(ready);
  assert.equal(result.outcome, "verified_absent");
  assert.match(await app.generator.generate(result), /無法判定是哪次操作刪除/);
  assert.deepEqual(app.get.mock.calls.slice(-2).map(({ arguments: [target] }) => target.eventId), ["Paper", "Paper"]);
  assert.equal(app.current(), undefined);
  assert.equal(app.jobs.size, 0);
});

test("查證時 Calendar 權限或網路異常保留 EXECUTING；重啟只查原 ID", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "with-you-t09-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = fixture(t, { path: join(dir, "test.sqlite") });
  await app.schedule(botEvent("Paper"));
  const ready = await app.run(remove, "刪掉 Paper");
  app.deleteOverride(({ eventId }) => {
    app.events.delete(eventId);
    app.listOverride(() => { throw apiError(404); });
    throw apiError(503);
  });
  assert.equal((await app.button(ready)).reason, "unknown");
  assert.equal(app.current().status, "EXECUTING");
  assert.equal(app.jobs.size, 2);
  app.db.close();
  const restarted = app.connect();
  await restarted.confirmation.recover(zone);
  assert.equal(restarted.current().status, "EXECUTING");
  assert.ok(restarted.records().every(({ status }) => status === "PENDING"));
  app.listOverride(() => ({ data: { accessRole: "writerWithoutPrivateAccess" } }));
  await restarted.confirmation.recover(zone);
  assert.equal(restarted.current().status, "EXECUTING");
  assert.ok(restarted.records().every(({ status }) => status === "PENDING"));
  app.listOverride(undefined);
  app.events.set(otherId, event(otherId, "另一筆 Paper"));
  const notify = t.mock.fn(async () => {});
  await restarted.confirmation.recover(zone, notify);
  assert.equal(restarted.repository.get(ready.controls.actionId).executionResult.outcome, "verified_absent");
  assert.ok(restarted.records().every(({ status }) => status === "CANCELLED"));
  assert.equal(notify.mock.calls[0].arguments[1].outcome, "verified_absent");
  assert.equal(app.deleteEvent.mock.callCount(), 1);
  assert.ok(app.events.has(otherId));
});

test("結果未知且原版本仍存在時保留執行中；版本變更後重啟顯示新摘要，等待確認", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const ready = await app.run(remove, "刪掉 Paper");
  app.deleteOverride(() => { throw apiError(503); });
  assert.equal((await app.button(ready)).reason, "unknown");
  await app.confirmation.recover(zone);
  assert.equal(app.current().status, "EXECUTING");
  app.events.set(eventId, { ...event(), etag: '"mock-v2"' });
  const notify = t.mock.fn(async () => {});
  await app.confirmation.recover(zone, notify);
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  const response = notify.mock.calls[0].arguments[1];
  assert.equal(response.type, "delete_ready");
  assert.equal(response.changed, true);
  assert.ok(response.controls.version > ready.controls.version);
  assert.equal(app.deleteEvent.mock.callCount(), 1);
});

test("紀錄已刪除後若程序中斷，恢復只執行提醒清理，保留 Calendar 已成功結果", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  const ready = await app.run(remove, "刪掉 Paper");
  const finish = t.mock.method(app.pending, "finishExecution", () => { throw new Error("interrupted"); });
  assert.equal((await app.button(ready)).reason, "unknown");
  assert.equal(app.current().executionResult.phase, "calendar_resolved");
  assert.equal(app.current().executionResult.outcome, "deleted");
  finish.mock.restore();
  const reads = app.get.mock.callCount();
  await app.confirmation.recover(zone);
  assert.equal(app.repository.get(ready.controls.actionId).executionResult.outcome, "deleted");
  assert.equal(app.deleteEvent.mock.callCount(), 1);
  assert.equal(app.get.mock.callCount(), reads);
});

test("提醒依 Calendar 與 Event ID 取消，只取消待發 Job，保留已發送與其他事件的提醒", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  await app.schedule(botEvent(otherId));
  const first = [...app.jobs.values()].find(({ at }) => at === Date.parse("2026-12-15T06:50:00Z"));
  app.advance(first.at - Date.parse(now));
  await first.run();
  assert.equal(app.sendReminder.mock.callCount(), 1);
  app.reminders.savePending({ calendarId: "another-calendar", eventId: "Paper", eventStartTime: "2026-12-15T07:00:00Z",
    reminderType: "AT_START" }, "2026-12-15T07:00:00Z");
  const ready = await app.run(remove, "刪掉 Paper");
  assert.equal((await app.button(ready)).cleanupFailed, false);
  const records = app.records();
  assert.deepEqual(records.filter((row) => row.calendar_id === calendarId && row.event_id === "Paper").map(({ status }) => status),
    ["SENT", "CANCELLED"]);
  assert.ok(records.filter((row) => row.calendar_id !== calendarId || row.event_id !== "Paper").every(({ status }) => status === "PENDING"));
  assert.equal(app.jobs.has(JSON.stringify([calendarId, "Paper", "2026-12-15T07:00:00.000Z", "AT_START"])), false);
});

test("提醒取消部分失敗能回報，不重送 DELETE；T08 校正能補清理並防止到期 Job 發送", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  const ready = await app.run(remove, "刪掉 Paper");
  const saved = t.mock.method(app.reminders, "cancelPending", () => { throw new Error("storage failure"); });
  const { run: fire } = [...app.jobs.values()][0];
  const result = await app.button(ready);
  assert.equal(result.outcome, "deleted");
  assert.equal(result.cleanupFailed, true);
  assert.match(await app.generator.generate(result), /提醒清理尚未完成/);
  const final = app.repository.get(ready.controls.actionId);
  assert.equal(final.status, "PARTIALLY_COMPLETED");
  assert.equal(final.executionResult.reminders.outcome, "PARTIAL");
  saved.mock.restore();
  app.advance(Date.parse("2026-12-15T06:50:00Z") - Date.parse(now));
  await fire();
  assert.equal(app.sendReminder.mock.callCount(), 0);
  await app.sync.syncRange(app.calendar, tomorrow);
  assert.ok(app.records().every(({ status }) => status === "CANCELLED"));
  assert.equal(app.deleteEvent.mock.callCount(), 1);
});

test("正在產生提醒文字時確認刪除，尚未送出的提醒不會發送", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  const { at, run } = [...app.jobs.values()][0];
  app.advance(at - Date.parse(now));
  const generate = app.generator.generate.bind(app.generator);
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  t.mock.method(app.generator, "generate", async (context) => {
    if (context.type !== "reminder") return generate(context);
    started();
    return new Promise((resolve) => { release = resolve; });
  });
  const sending = run();
  await entered;
  const ready = await app.run(remove, "刪掉 Paper");
  assert.equal((await app.button(ready)).outcome, "deleted");
  release("這則提醒的內容在刪除後才產生");
  await sending;
  assert.equal(app.sendReminder.mock.callCount(), 0);
  assert.ok(app.records().every(({ status }) => status === "CANCELLED"));
});

test("新增草稿進行中插入唯讀，提議切換時保留 Payload，繼續後提供新版確認", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const draft = await app.run(create, "新增明天 15:00 到 16:00 讀書");
  const before = app.current();
  assert.equal((await app.run({ intent: "query_events", range: tomorrow }, "明天有什麼事")).type, "query_result");
  assert.deepEqual(app.current(), before);
  const proposal = await app.run(remove, "另外刪掉 Paper");
  assert.equal(proposal.type, "switch_prompt");
  assert.deepEqual(app.current().payload, before.payload);
  assert.equal(app.current().pendingSwitch.draft.actionType, "delete");
  assert.equal(app.db.all("SELECT * FROM pending_actions").length, 1);
  assert.equal((await app.button(draft)).reason, "invalid");
  assert.equal((await app.run({ intent: "switch_operation" }, "確認")).reason, "invalid");
  const kept = await app.run({ intent: "keep_operation" }, "繼續原操作");
  assert.equal(kept.switched, false);
  assert.equal(kept.response.type, "draft_ready");
  assert.deepEqual(app.current().payload, before.payload);
  assert.equal(app.current().pendingSwitch, undefined);
  assert.equal((await app.button(proposal, "switch")).reason, "invalid");
});

test("切換確認按鈕驗證版本、時效及身分；競爭時只建立一筆新 Active，且新操作要另行確認", async (t) => {
  const app = fixture(t);
  app.events.set(eventId, event());
  const draft = await app.run(create, "新增明天 15:00 到 16:00 讀書");
  const proposal = await app.run(remove, "刪掉 Paper");
  const [{ custom_id }] = confirmationButtons(proposal.controls).toJSON().components.filter((button) => button.label === "取消原操作並切換");
  const decoded = readConfirmationButton(custom_id);
  assert.equal(decoded.operation, "switch");
  assert.equal((await app.button(proposal, "switch", { ...owner, userId: "wrong" })).reason, "invalid");
  assert.equal((await app.button(proposal, "switch", { ...owner, channelId: "wrong" })).reason, "invalid");
  const [switchResult, repeat] = await Promise.all([
    app.workflow.handleButton({ ...owner, ...decoded }, zone),
    app.workflow.handleButton({ ...owner, ...decoded }, zone),
  ]);
  assert.equal(switchResult.switched, true);
  assert.equal(switchResult.response.type, "delete_ready");
  assert.equal(repeat.reason, "invalid");
  assert.equal(app.repository.get(draft.actionId).status, "CANCELLED");
  assert.equal(app.db.all("SELECT * FROM pending_actions WHERE finished_at IS NULL").length, 1);
  assert.equal((await app.button(draft)).reason, "invalid");
  assert.equal(app.deleteEvent.mock.callCount(), 0);
  assert.match(await app.generator.generate(switchResult), /已取消原操作/);
  const attempt = await app.run(create, "新增明天 15:00 到 16:00 讀書");
  app.advance(5 * 60_000);
  assert.equal((await app.button(attempt, "switch")).reason, "invalid");
  assert.equal(app.current().actionType, "delete");
});

test("刪除待確認時可以切換至新的新增草稿，原事件及提醒保留", async (t) => {
  const app = fixture(t);
  await app.schedule(botEvent("Paper"));
  const ready = await app.run(remove, "刪掉 Paper");
  assert.equal((await app.run(create, "另外新增明天 15:00 到 16:00 讀書")).type, "switch_prompt");
  const switched = await app.run({ intent: "switch_operation" }, "取消原操作並切換");
  assert.equal(switched.switched, true);
  assert.equal(switched.response.type, "draft_ready");
  assert.equal(app.current().payload.title, "讀書");
  assert.equal((await app.button(ready)).reason, "invalid");
  assert.ok(app.events.has("Paper"));
  assert.ok(app.records().every(({ status }) => status === "PENDING"));
});

test("若建立切換目標失敗，SQLite 交易回滾原草稿的取消", async (t) => {
  const app = fixture(t);
  await app.run(create, "新增明天 15:00 到 16:00 讀書");
  const proposal = await app.run(remove, "刪掉 Paper");
  const before = app.current();
  const save = app.repository.save.bind(app.repository);
  t.mock.method(app.repository, "save", (action, version) => version === undefined ? false : save(action, version));
  assert.equal((await app.button(proposal, "switch")).reason, "invalid");
  assert.deepEqual(app.current(), before);
});

test("Parser 驗證刪除欄位出自使用者文字，拒絕 Event ID，唯讀查詢不轉成切換", async () => {
  const input = { currentMessage: "刪除明天的 Paper", now, timezone: zone,
    activePendingAction: { actionType: "create", status: "COLLECTING" } };
  let data = { intent: "delete_event", dateText: "明天", fields: { keyword: "Paper" } };
  const parser = new LlmParser({ generateJson: async () => data }, "mock");
  assert.deepEqual(await parser.parse(input), command("delete_event", { keyword: "Paper" }, "明天"));
  data.fields.eventId = eventId;
  await assert.rejects(parser.parse(input), /Invalid delete field/);
  data.fields = { keyword: "invented" };
  await assert.rejects(parser.parse(input), /Invalid delete field/);
  data = { intent: "query_events", dateText: "明天" };
  const query = { ...input, currentMessage: "查一下明天的行程" };
  assert.deepEqual(await parser.parse(query), { intent: "query_events", range: tomorrow });
  data = { intent: "delete_event", dateText: "明天" };
  assert.deepEqual(await parser.parse(query), { intent: "query_events", range: tomorrow });
});
