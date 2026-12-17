const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { ChannelType, Client, Events } = require("discord.js");
const { google } = require("googleapis");
const { startDiscordBot } = require("../dist/discord/client");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { startPendingExpiration } = require("../dist/pending/expiration");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { setupCalendarHandlers } = require("../dist/query/setup");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");

const userId = "123456789012345678";
const channelId = "234567890123456789";
const calendarId = "t10-test";
const zone = "Asia/Taipei";
const now = "2026-12-14T04:00:00.000Z";
const owner = { userId, channelId };
const eventRange = { start: "2026-12-15T07:00:00.000Z", end: "2026-12-15T09:00:00.000Z" };

function testPaths(t) {
  const directory = mkdtempSync(join(tmpdir(), "with-you-t10-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const credentials = join(directory, "credentials.json");
  const token = join(directory, "token.json");
  writeFileSync(credentials, JSON.stringify({ installed: { client_id: "test-client", client_secret: "test-only" } }));
  writeFileSync(token, JSON.stringify({ refresh_token: "test-refresh", scope: "https://www.googleapis.com/auth/calendar.events" }));
  return { GOOGLE_CALENDAR_ID: calendarId, GOOGLE_CALENDAR_CREDENTIALS_PATH: credentials,
    GOOGLE_CALENDAR_TOKEN_PATH: token, GEMINI_PARSER_MODEL: "test-parser", GEMINI_GENERATOR_MODEL: "test-generator", APP_TIMEZONE: zone };
}

test("IT-02/03 只以成功送出的最新摘要接受文字確認；重啟後先重顯摘要", async (t) => {
  const env = testPaths(t);
  const db = new DatabaseClient(":memory:");
  t.after(() => db.close());
  const repository = new PendingActionRepository(db);
  let time = Date.parse(now);
  const pending = new PendingActionWorkflow(repository, () => new Date(time));
  t.mock.method(Date, "now", () => time);
  const event = () => ({ id: "t10-target", summary: "測試行程", start: { dateTime: eventRange.start },
    end: { dateTime: eventRange.end }, etag: '"test-etag"', updated: now });
  const insert = t.mock.fn(async ({ requestBody }) => ({ data: { ...requestBody, updated: now } }));
  const remove = t.mock.fn(async () => ({}));
  t.mock.method(google, "calendar", () => ({
    events: { list: async () => ({ data: { items: [event()] } }), get: async () => ({ data: event() }), insert, delete: remove },
    freebusy: { query: async () => ({ data: { calendars: { [calendarId]: { busy: [] } } } }) },
  }));
  const outputs = new Map([
    ["新增明天15:00到17:00的測試行程", { intent: "create_event", dateText: "明天",
      fields: { title: "測試行程", startTime: "15:00", endTime: "17:00" } }],
    ["確認新增", { intent: "confirm_draft", dateText: "" }],
    ["刪除測試行程", { intent: "delete_event", dateText: "", fields: { keyword: "測試行程" } }],
    ["確認刪除", { intent: "confirm_draft", dateText: "" }],
  ]);
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const body = await new Request(input, init).json();
    const { currentMessage, references } = JSON.parse(body.contents[0].parts[0].text);
    if (references) {
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ response: "" }) }] } }] });
    }
    assert.ok(outputs.has(currentMessage));
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(outputs.get(currentMessage)) }] } }] });
  });
  const start = () => setupCalendarHandlers("mock-key", env, { repository, workflow: pending, allowedUserId: userId });
  const send = (handlers, text, notify, receivedAt = new Date(time).toISOString()) =>
    handlers.handleMessage({ ...owner, text, receivedAt, messageId: "test-message" }, notify);
  const first = await start();
  await assert.rejects(send(first, "新增明天15:00到17:00的測試行程", async () => { throw new Error("mock send failed"); }));
  assert.equal(insert.mock.callCount(), 0);
  const messages = [];
  const notify = async (text, controls) => messages.push({ text, controls });
  const priorMessage = new Date(time).toISOString();
  time += 1000;
  await send(first, "確認新增", notify);
  assert.match(messages.at(-1).text, /確認要新增/);
  assert.equal(insert.mock.callCount(), 0);
  await send(first, "確認新增", notify, priorMessage);
  assert.equal(insert.mock.callCount(), 0);
  await send(first, "確認新增", notify);
  assert.equal(insert.mock.callCount(), 1);

  await send(first, "刪除測試行程", notify);
  const beforeRestart = messages.at(-1).controls;
  const restarted = await start();
  time += 1000;
  await send(restarted, "確認刪除", notify);
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(messages.at(-1).controls, beforeRestart);
  assert.match(messages.at(-1).text, /請確認是否刪除/);
  await send(restarted, "確認刪除", notify);
  assert.equal(remove.mock.callCount(), 1);
  assert.match(messages.at(-1).text, /^已刪除行程/);
});

test("IT-07 Discord SDK 收到不確定的 5xx 只送一次，關閉等待進行中的文字與互動", async (t) => {
  let client;
  t.mock.method(Client.prototype, "login", async function () { client = this; return "mock-login"; });
  const destroy = t.mock.method(Client.prototype, "destroy", async () => {});
  const message = Promise.withResolvers();
  const interaction = Promise.withResolvers();
  const handleMessage = t.mock.fn(() => message.promise);
  const handleInteraction = t.mock.fn(() => interaction.promise);
  const onReady = t.mock.fn();
  const bot = await startDiscordBot("mock-discord-token", userId, handleMessage, onReady, handleInteraction);

  const request = t.mock.fn(async () => new Response(null, { status: 503 }));
  client.rest.options.makeRequest = request;
  await assert.rejects(client.rest.post(`/channels/${channelId}/messages`, {
    body: { content: "mock message" }, auth: false,
  }));
  assert.equal(request.mock.callCount(), 1);

  const [onMessage] = client.listeners(Events.MessageCreate);
  const [onInteraction] = client.listeners(Events.InteractionCreate);
  const source = { id: "mock-message", channelId, createdAt: new Date(now), content: "確認新增",
    channel: { type: ChannelType.GuildText }, author: { id: userId, bot: false } };
  const button = { channelId, channel: source.channel, isButton: () => true, user: { id: userId, bot: false },
    customId: "calendar-create:confirm:12345678-1234-1234-1234-123456789abc:1", async deferReply() {} };
  const runningMessage = onMessage(source);
  const runningInteraction = onInteraction(button);
  await Promise.resolve();
  let drained = false;
  const stopping = bot.stopAccepting().then(() => { drained = true; });
  client.emit(Events.ClientReady);
  assert.equal(onReady.mock.callCount(), 0);
  await onMessage(source);
  await onInteraction(button);
  assert.equal(drained, false);
  assert.equal(handleMessage.mock.callCount(), 1);
  assert.equal(handleInteraction.mock.callCount(), 1);
  assert.equal(destroy.mock.callCount(), 0);
  message.resolve();
  interaction.resolve();
  await Promise.all([runningMessage, runningInteraction, stopping]);
  await bot.disconnect();
  assert.equal(destroy.mock.callCount(), 1);
});

test("IT-07 Discord 登入失敗會釋放已建立的 Client", async (t) => {
  t.mock.method(Client.prototype, "login", async () => { throw new Error("mock login failed"); });
  const destroy = t.mock.method(Client.prototype, "destroy", async () => {});
  await assert.rejects(startDiscordBot("mock-discord-token", userId), /mock login failed/);
  assert.equal(destroy.mock.callCount(), 1);
});

test("IT-07 停止逾時掃描會等當前通知完成", async () => {
  const delivery = Promise.withResolvers();
  const stop = startPendingExpiration({ expireDue: () => [{ channelId }] }, () => delivery.promise);
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  delivery.resolve();
  await stopping;
  assert.equal(stopped, true);
});

test("IT-01/02/03 日期格式一致、跨日可辨識、一般回覆省略識別碼及版本", async () => {
  const generator = new ResponseGenerator();
  const range = { start: "2026-12-15T15:00:00Z", end: "2026-12-15T17:00:00Z" };
  const event = { ...owner, eventId: "secret-event-id", calendarId, title: "跨日行程", startTime: range.start, endTime: range.end };
  const controls = { actionId: "secret-action-id", version: 42, kind: "delete" };
  const cases = [
    { type: "query_result", range, timezone: zone, events: [event] },
    { type: "draft_ready", timezone: zone, title: event.title, range, ...controls },
    { type: "draft_slots", timezone: zone, slots: [range], duration: 90, version: 42, conflict: range },
    { type: "draft_no_slots", timezone: zone, busy: [range], search: range, duration: 90 },
    { type: "delete_ready", timezone: zone, controls, event },
    { type: "delete_candidates", timezone: zone, events: [event], version: 42 },
  ];
  for (const context of cases) {
    const reply = await generator.generate(context, { now: Date.parse(now) });
    assert.match(reply, /明天(?:晚上十一點到後天凌晨一點| 23:00–後天 01:00)/);
    assert.doesNotMatch(reply, /2026-12-|\+08:00|版本 42|secret-action-id|secret-event-id/);
  }
  const slots = await generator.generate(cases[2]);
  assert.match(slots, /1 小時 30 分鐘/);
  assert.match(slots, /第一個/);
});
