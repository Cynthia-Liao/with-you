const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ChannelType, Client, Events } = require("discord.js");
const { registerMessageListener } = require("../dist/discord/client");
const { LlmClient } = require("../dist/llm/client");
const { LlmParser } = require("../dist/llm/parser");
const { assemblePersonaPrompt, personaIds } = require("../dist/llm/persona-prompt");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { PersonaPreferenceService } = require("../dist/persona/preference-service");
const { ActionSwitchWorkflow } = require("../dist/query/action-switch-workflow");
const { ConfirmationWorkflow } = require("../dist/query/confirmation-workflow");
const { CreateEventWorkflow } = require("../dist/query/create-workflow");
const { createMessageHandler } = require("../dist/query/message-handler");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");
const { PersonaPreferenceRepository } = require("../dist/storage/persona-preference-repository");
const { ReminderRepository } = require("../dist/storage/reminder-repository");

const started = Date.parse("2026-12-16T04:00:00Z");
const timezone = "Asia/Taipei";
const owner = { userId: "123456789012345678", channelId: "234567890123456789" };
const chat = { intent: "casual_chat", dateText: "" };

function fixture(t, respond = () => chat, generate = () => ({ response: "合成回覆 1。🙂" })) {
  t.mock.timers.enable({ apis: ["Date"], now: started });
  const db = new DatabaseClient(":memory:");
  t.after(() => db.close());
  const repository = new PendingActionRepository(db);
  const pending = new PendingActionWorkflow(repository);
  const preferences = new PersonaPreferenceService(new PersonaPreferenceRepository(db));
  const reminder = new ReminderRepository(db);
  const reminderKey = { calendarId: "synthetic", eventId: "synthetic", eventStartTime: "2026-12-17T00:00:00.000Z",
    reminderType: "BEFORE_START" };
  reminder.savePending(reminderKey, "2026-12-16T23:50:00.000Z");
  const calendar = {
    listEvents: t.mock.fn(async () => []),
    checkConflict: t.mock.fn(async () => []),
    findAvailableSlots: t.mock.fn(async () => assert.fail("非本情境的 Calendar 呼叫")),
  };
  const getWriteCalendar = t.mock.fn(async () => assert.fail("本情境不能存取 Calendar 寫入介面"));
  const draft = new CreateEventWorkflow(calendar, pending);
  const confirmation = new ConfirmationWorkflow(owner.userId, repository, pending, getWriteCalendar, draft);
  const switcher = new ActionSwitchWorkflow(owner.userId, pending, draft);
  const workflow = new WorkflowManager(calendar, draft, confirmation, undefined, switcher, () => true);
  const parserRequests = t.mock.fn(respond);
  const generatorRequests = t.mock.fn(generate);
  const client = new LlmClient({
    async generateContent(request) {
      const input = JSON.parse(request.contents);
      const result = await (request.model === "parser" ? parserRequests : generatorRequests)(input, request.config);
      return { text: JSON.stringify(result) };
    },
  });
  const parser = new LlmParser(client, "parser");
  // Even when the existing scheduling experiment uses strict validation, casual chat accepts free prose.
  const generator = new ResponseGenerator(client, "generator", preferences, true);
  const handler = createMessageHandler(timezone, parser, workflow, generator, repository);
  const notify = t.mock.fn(async () => {});
  const send = (text) => handler({ ...owner, text, receivedAt: new Date().toISOString(), messageId: "synthetic" }, notify);
  return { db, repository, pending, preferences, reminder, reminderKey, calendar, getWriteCalendar, parser, workflow, handler,
    parserRequests, generatorRequests, notify, send };
}

test("casual chat schema and runtime pass only the user's current words to generation", async (t) => {
  const examples = [
    ["哥哥！", chat],
    ["寶寶在嗎？", chat],
    ["早安", { intent: "unclear", dateText: "" }],
    ["想抱抱嘛。", chat],
    ["今天好累喔。", { intent: "query_events", dateText: "今天" }],
    ["今天做不好，有點挫折。", chat],
    ["我不想讀 paper。", { intent: "delete_event", dateText: "", fields: { keyword: "讀 paper" } }],
    ["不想動嘛。", chat],
    ["我才讀了一頁。", chat],
    ["終於做完了！", chat],
    ["不要再勸我了，我今天真的想休息。", { intent: "cancel_draft", dateText: "" }],
    ["我頭暈，好不舒服。", { intent: "update_draft", dateText: "" }],
  ];
  const app = fixture(t, ({ currentMessage }) => examples.find(([text]) => text === currentMessage)[1]);
  for (const [text] of examples) await app.send(text);
  assert.equal(app.parserRequests.mock.callCount(), examples.length);
  assert.equal(app.generatorRequests.mock.callCount(), examples.length);
  assert.equal(app.calendar.listEvents.mock.callCount(), 0);
  assert.equal(app.calendar.checkConflict.mock.callCount(), 0);
  assert.equal(app.getWriteCalendar.mock.callCount(), 0);
  assert.equal(app.repository.findActive(owner.userId), undefined);
  assert.equal(app.db.all("SELECT * FROM pending_actions").length, 0);
  assert.equal(app.reminder.findByKey(app.reminderKey).status, "PENDING");
  for (const [index, [currentMessage]] of examples.entries()) {
    const [, parserConfig] = app.parserRequests.mock.calls[index].arguments;
    assert.ok(parserConfig.responseJsonSchema.properties.intent.enum.includes("casual_chat"));
    const [context, generatorConfig] = app.generatorRequests.mock.calls[index].arguments;
    assert.equal(context.businessResult.type, "casual_chat");
    assert.deepEqual(context.context, { operationSummaryIncluded: false, currentMessage });
    assert.deepEqual(context.allowedNextActions, []);
    assert.equal(context.references, undefined);
    assert.ok(generatorConfig.systemInstruction.includes("不再勸做事"));
    assert.ok(generatorConfig.systemInstruction.includes("不追加要求"));
    assert.equal(generatorConfig.tools, undefined);
    assert.equal(generatorConfig.httpOptions.retryOptions.attempts, 1);
    assert.equal(app.notify.mock.calls[index].arguments.length, 1);
  }
});

test("persona switches through Discord select the matching T11 prompt for the same chat", async (t) => {
  const app = fixture(t);
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  registerMessageListener(client, owner.userId, app.handler, undefined, app.preferences);
  const [listener] = client.listeners(Events.MessageCreate);
  const send = t.mock.fn(async () => {});
  const channel = { type: ChannelType.GuildText, send };
  const emit = (content, userId = owner.userId) => listener({ id: "synthetic", channelId: owner.channelId, createdAt: new Date(),
    author: { id: userId, bot: false }, channel, content });
  await emit("在嗎？", "other-user");
  assert.equal(app.parserRequests.mock.callCount(), 0);
  for (const [index, persona] of personaIds.entries()) {
    await emit(`!persona ${persona}`);
    await emit("在嗎？");
    const [input, config] = app.generatorRequests.mock.calls[index].arguments;
    assert.ok(config.systemInstruction.endsWith(assemblePersonaPrompt(persona)));
    assert.equal(input.context.currentMessage, "在嗎？");
    assert.deepEqual(send.mock.calls.at(-1).arguments[0].allowedMentions, { parse: [] });
  }
  assert.equal(app.parserRequests.mock.callCount(), 3);
  assert.equal(app.generatorRequests.mock.callCount(), 3);
  assert.equal(app.calendar.listEvents.mock.callCount(), 0);
});

test("chat leaves pending and reminder rows intact, while subsequent date, start and duration update the original draft", async (t) => {
  const app = fixture(t);
  const action = app.pending.create(owner, { actionType: "create", payload: { title: "讀 paper" } });
  const reminder = app.reminder.findByKey(app.reminderKey);
  t.mock.timers.tick(30_000);
  await app.send("今天好累喔。");
  assert.deepEqual(app.repository.get(action.id), action);
  assert.deepEqual(app.reminder.findByKey(app.reminderKey), reminder);
  assert.equal(app.calendar.listEvents.mock.callCount(), 0);
  assert.equal(app.calendar.checkConflict.mock.callCount(), 0);
  assert.deepEqual(app.parserRequests.mock.calls[0].arguments[0].activePendingAction, { actionType: "create", status: "COLLECTING" });
  assert.equal(JSON.stringify(app.generatorRequests.mock.calls[0].arguments[0]).includes("讀 paper"), false);

  const active = () => app.repository.findActive(owner.userId);
  await app.send("明天");
  assert.equal(active().payload.localDate, "2026-12-17");
  assert.ok(active().expiresAt > action.expiresAt);
  await app.send("早上七點");
  assert.equal(active().payload.startTime, "2026-12-16T23:00:00.000Z");
  await app.send("一個小時");
  const ready = active();
  assert.equal(ready.id, action.id);
  assert.equal(ready.status, "AWAITING_CONFIRMATION");
  assert.equal(ready.payload.title, "讀 paper");
  assert.equal(ready.payload.durationMinutes, 60);
  assert.equal(app.calendar.checkConflict.mock.callCount(), 1);
  const controls = app.notify.mock.calls.at(-1).arguments[1];
  assert.deepEqual(controls, { actionId: ready.id, version: ready.version });

  await app.send("哥哥我好睏。");
  assert.deepEqual(app.repository.get(action.id), ready);
  assert.equal(app.notify.mock.calls.at(-1).arguments.length, 1);
  await app.send("取消");
  assert.equal(active(), undefined);
  assert.equal(app.repository.get(action.id).status, "CANCELLED");
  assert.deepEqual(app.reminder.findByKey(app.reminderKey), reminder);
  assert.equal(app.getWriteCalendar.mock.callCount(), 0);
});

test("mixed messages retain scheduling and a pending switch does not intercept chat", async (t) => {
  const app = fixture(t, ({ currentMessage }) =>
    currentMessage === "好累，幫我安排明天讀 paper" ? { intent: "create_event", dateText: "明天", fields: { title: "讀 paper" } } : chat);
  await app.send("好累，幫我安排明天讀 paper");
  const action = app.repository.findActive(owner.userId);
  assert.equal(action.payload.title, "讀 paper");
  assert.equal(action.payload.localDate, "2026-12-17");

  const waiting = app.pending.proposeSwitch(action, {
    draft: { actionType: "create", payload: { title: "寫作" } }, requestedAt: new Date().toISOString(),
  });
  await app.send("我有點不舒服。");
  assert.deepEqual(app.repository.get(waiting.id), waiting);
  assert.equal(app.notify.mock.calls.at(-1).arguments.length, 1);
  await app.send("哥哥我好累，可以幫我查明天的行程嗎？");
  assert.equal(app.calendar.listEvents.mock.callCount(), 1);
  assert.deepEqual(app.calendar.listEvents.mock.calls[0].arguments, [{
    start: "2026-12-16T16:00:00.000Z", end: "2026-12-17T16:00:00.000Z",
  }]);
  assert.deepEqual(app.repository.get(waiting.id), waiting);
  await app.send("繼續原操作");
  const kept = app.repository.findActive(owner.userId);
  assert.equal(kept.id, action.id);
  assert.equal(kept.pendingSwitch, undefined);
  assert.deepEqual(kept.payload, action.payload);
  assert.equal(app.getWriteCalendar.mock.callCount(), 0);
});

test("casual output with scheduling fields is rejected and an ambiguous cancellation leaves the draft alone", async (t) => {
  const app = fixture(t, ({ currentMessage }) => currentMessage === "在嗎" ? { ...chat, fields: { title: "在嗎" } } : chat);
  const action = app.pending.create(owner, { actionType: "create", payload: { title: "讀 paper" } });
  await app.send("在嗎");
  assert.equal(app.generatorRequests.mock.callCount(), 0);
  assert.match(app.notify.mock.calls[0].arguments[0], /沒能解析/);
  await app.send("取消？");
  assert.deepEqual(app.repository.get(action.id), action);
  assert.equal(app.generatorRequests.mock.callCount(), 1);
  assert.equal(app.calendar.listEvents.mock.callCount(), 0);
  const confirm = await app.parser.parse({ currentMessage: "確認新增", now: new Date().toISOString(), timezone,
    activePendingAction: { actionType: "create", status: "AWAITING_CONFIRMATION" } });
  assert.deepEqual(confirm, { intent: "confirm_draft", relationship: "current", dateText: "", fields: {} });
});

test("429／503 preserve existing Parser retries, single Generator attempt and fixed fallback", async (t) => {
  const failure = (status) => Object.assign(new Error("synthetic API failure"), { status });
  const statuses = [429, 503];
  const generatorStatuses = [429, 503];
  const app = fixture(t, () => {
    if (statuses.length) throw failure(statuses.shift());
    return chat;
  }, () => { throw failure(generatorStatuses.shift()); });
  const action = app.pending.create(owner, { actionType: "create", payload: { title: "讀 paper" } });
  const reminder = app.reminder.findByKey(app.reminderKey);
  await app.send("在嗎？");
  assert.equal(app.parserRequests.mock.callCount(), 2);
  assert.equal(app.generatorRequests.mock.callCount(), 0);
  assert.match(app.notify.mock.calls[0].arguments[0], /沒能解析/);
  await app.send("今天好累");
  await app.send("我想休息");
  assert.equal(app.parserRequests.mock.callCount(), 4);
  assert.equal(app.generatorRequests.mock.callCount(), 2);
  for (const { arguments: [text] } of app.notify.mock.calls.slice(1)) assert.match(text, /沒能接上/);
  assert.deepEqual(app.repository.get(action.id), action);
  assert.deepEqual(app.reminder.findByKey(app.reminderKey), reminder);
  assert.equal(app.calendar.listEvents.mock.callCount(), 0);
});
