const assert = require("node:assert/strict");
const { test } = require("node:test");
const { CalendarService } = require("../dist/calendar/calendar-service");
const { GoogleCalendarClient } = require("../dist/calendar/google-calendar-client");
const { durationMinutes, eventEnd, eventStart, mergeBusy, overlaps, subtractBusy } = require("../dist/calendar/time");
const { LlmParser } = require("../dist/llm/parser");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { CreateEventWorkflow } = require("../dist/query/create-workflow");
const { createMessageHandler } = require("../dist/query/message-handler");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");

const now = "2026-12-14T04:00:00.000Z";
const zone = "Asia/Taipei";
const owner = { userId: "user", channelId: "channel" };
const instant = (clock) => new Date(`2026-12-15T${clock}:00+08:00`).toISOString();
const range = (start, end) => ({ start: instant(start), end: instant(end) });
const command = (intent, fields = {}, dateText = "") => ({
  intent, fields, dateText, relationship: ["create_event", "new_operation"].includes(intent) ? "new" : "current",
});
const exact = command("create_event", { title: "讀 paper", startTime: "15:00", endTime: "17:00" }, "明天");
const preference = command("create_event", { title: "讀 paper", dayPeriod: "下午", durationText: "兩個小時" }, "明天");

function fixture(t, initialBusy = []) {
  const database = new DatabaseClient(":memory:");
  t.after(() => database.close());
  const repository = new PendingActionRepository(database);
  let timestamp = Date.parse(now);
  let busy = initialBusy;
  let error;
  const pending = new PendingActionWorkflow(repository, () => new Date(timestamp));
  const list = t.mock.fn(async () => ({ data: { items: [] } }));
  let beforeQuery;
  const query = t.mock.fn(async () => {
    await beforeQuery?.();
    if (error) throw error;
    return { data: { calendars: { "actual-calendar-id": { busy } } } };
  });
  const calendar = new CalendarService(new GoogleCalendarClient({ list }, { query }), "primary");
  const workflow = new WorkflowManager(calendar, new CreateEventWorkflow(calendar, pending));
  const current = () => repository.findActive(owner.userId);
  const run = (parsed, active = current(), speaker = owner) =>
    workflow.handleParsed(parsed, zone, { message: { ...speaker, receivedAt: now }, active });
  return {
    workflow, pending, repository, query, list, run, current, calendar,
    busy(next) { busy = next; },
    fail(next) { error = next; },
    pause(next) { beforeQuery = next; },
    advance(ms) { timestamp += ms; },
  };
}

test("半開區間、時長運算和裁切後合併相鄰及重疊的 busy", () => {
  assert.equal(eventEnd(instant("15:00"), 120), instant("17:00"));
  assert.equal(eventStart(instant("17:00"), 120), instant("15:00"));
  assert.equal(durationMinutes(range("15:00", "17:00")), 120);
  assert.equal(overlaps(range("13:00", "15:00"), range("15:00", "16:00")), false);
  const bounds = range("12:00", "18:00");
  const busy = [range("16:00", "19:00"), range("13:00", "14:30"), range("14:30", "15:00"), range("13:30", "14:00")];
  assert.deepEqual(mergeBusy(busy, bounds), [range("13:00", "15:00"), range("16:00", "18:00")]);
  assert.deepEqual(subtractBusy(bounds, busy), [range("12:00", "13:00"), range("15:00", "16:00")]);
});

test("一次提供完整資料，相鄰的手動事件無衝突；確認後仍維持原草稿", async (t) => {
  const app = fixture(t, [range("13:00", "15:00"), range("17:00", "18:00")]);
  const ready = await app.run(exact);
  assert.equal(ready.type, "draft_ready");
  assert.deepEqual(ready.range, range("15:00", "17:00"));
  const saved = app.current();
  assert.equal(saved.status, "AWAITING_CONFIRMATION");
  const result = await app.run(command("confirm_draft"));
  assert.deepEqual(result, { type: "draft_notice", reason: "confirmation_only" });
  assert.deepEqual(app.current(), saved);
  assert.equal(app.query.mock.callCount(), 1);
  assert.equal(app.list.mock.callCount(), 0);
});

test("開始或結束時間搭配時長，能推出另一端", async (t) => {
  const app = fixture(t);
  const ready = await app.run(command("create_event", { title: "讀書", startTime: "15:00", durationText: "兩小時" }, "明天"));
  assert.deepEqual(ready.range, range("15:00", "17:00"));
  const other = fixture(t);
  const fromEnd = await other.run(command("create_event", { title: "讀書", endTime: "17:00", durationText: "120 分鐘" }, "明天"));
  assert.deepEqual(fromEnd.range, range("15:00", "17:00"));
});

test("多輪保留既有欄位；日期本身不會變成午夜開始", async (t) => {
  const app = fixture(t);
  assert.equal((await app.run(command("create_event", {}, "明天"))).type, "draft_missing");
  assert.equal(app.current().payload.startTime, undefined);
  assert.equal((await app.run(command("update_draft", { title: "讀 paper" }))).type, "draft_missing");
  app.advance(60_000);
  assert.equal((await app.run(command("update_draft", { startTime: "下午三點半" }))).type, "draft_missing");
  const ready = await app.run(command("update_draft", { durationText: "一個半小時" }));
  assert.equal(ready.title, "讀 paper");
  assert.deepEqual(ready.range, range("15:30", "17:00"));
  assert.equal(app.current().expiresAt, "2026-12-14T04:06:00.000Z");
});

test("日期與時長先詢問時間；偏好或確切時間可先於日期補充", async (t) => {
  const app = fixture(t);
  const missing = await app.run(command("create_event", { title: "讀書", durationText: "兩小時" }, "明天"));
  assert.equal(missing.type, "draft_missing");
  assert.equal(app.query.mock.callCount(), 0);
  const second = fixture(t);
  assert.equal((await second.run(command("create_event", { title: "讀書", dayPeriod: "下午", durationText: "兩小時" }))).type, "draft_missing");
  assert.deepEqual((await second.run(command("update_draft", {}, "明天"))).slots, [range("12:00", "18:00")]);
  const third = fixture(t);
  await third.run(command("create_event", { title: "讀書", startTime: "下午三點", durationText: "兩小時" }));
  assert.deepEqual((await third.run(command("update_draft", {}, "明天"))).range, range("15:00", "17:00"));
});

test("偏好搜尋列出時間排序的連續空檔，允許在其中指定任意合法開始時間", async (t) => {
  const app = fixture(t, [range("14:00", "15:00")]);
  const result = await app.run(preference);
  assert.deepEqual(result.slots, [range("12:00", "14:00"), range("15:00", "18:00")]);
  assert.equal(app.current().status, "AWAITING_SELECTION");
  const previous = app.current();
  assert.deepEqual(await app.run(command("select_slot", { startTime: "五點" })), { type: "draft_notice", reason: "invalid_selection" });
  assert.deepEqual(app.current(), previous);
  const selected = await app.run(command("select_slot", { startTime: "三點半" }));
  assert.deepEqual(selected.range, range("15:30", "17:30"));
  assert.equal(app.current().payload.candidateSlots, undefined);
});

test("候選允許直接以序號選擇，仍驗證顯式版本與並行讀取的舊草稿", async (t) => {
  const app = fixture(t);
  await app.run(preference);
  const previous = app.current();
  const next = await app.run(command("update_draft", { preferredStart: "14:00", preferredEnd: "18:00" }));
  assert.equal((await app.run(command("select_slot", { selectionText: "第一個", versionText: `版本 ${previous.version}` }))).reason, "stale");
  assert.equal((await app.run(command("select_slot", { startTime: "15:00" }), previous)).reason, "stale");
  assert.ok(next.version > previous.version);
  const chosen = await app.run(command("select_slot", { selectionText: "第一個" }));
  assert.deepEqual(chosen.range, range("14:00", "16:00"));
});

test("選擇時以 FreeBusy 重查完整區間，已被佔用時更新候選", async (t) => {
  const app = fixture(t);
  const first = await app.run(preference);
  app.busy([range("15:30", "17:30")]);
  const next = await app.run(command("select_slot", { startTime: "15:00" }));
  assert.equal(next.type, "draft_slots");
  assert.deepEqual(next.conflict, range("15:00", "17:00"));
  assert.deepEqual(next.slots, [range("12:00", "15:30")]);
  assert.ok(next.version > first.version);
  assert.equal(app.query.mock.callCount(), 3);
});

test("精確時間有衝突時，優先採用明確窗口，否則搜尋同日 08:00–22:00", async (t) => {
  const app = fixture(t, [range("15:00", "17:00")]);
  assert.deepEqual((await app.run(exact)).slots, [range("08:00", "15:00"), range("17:00", "22:00")]);
  const other = fixture(t, [range("15:00", "17:00")]);
  const result = await other.run(command("create_event", { ...exact.fields, preferredStart: "13:00", preferredEnd: "18:00" }, "明天"));
  assert.deepEqual(result.slots, [range("13:00", "15:00")]);
});

test("不拼接不連續的空檔；忙碌全天事件也會阻擋", async (t) => {
  const app = fixture(t, [range("13:00", "14:00"), range("15:00", "16:00"), range("17:00", "18:00")]);
  const none = await app.run(preference);
  assert.equal(none.type, "draft_no_slots");
  assert.equal(none.busy.length, 3);
  assert.equal(none.duration, 120);
  const allDay = fixture(t, [{ start: "2026-12-15T00:00:00+08:00", end: "2026-12-16T00:00:00+08:00" }]);
  const result = await allDay.run(preference);
  assert.equal(result.type, "draft_no_slots");
  assert.deepEqual(result.busy, [range("12:00", "18:00")]);
  assert.equal(allDay.list.mock.callCount(), 0);
  assert.deepEqual(allDay.query.mock.calls[0].arguments[0].requestBody.items, [{ id: "primary" }]);
});

test("改開始時間先保留原起訖等待釐清；兩種答案各自得到一致時間", async (t) => {
  for (const [resolution, end] of [["keep_duration", "18:00"], ["keep_end", "17:00"]]) {
    const app = fixture(t);
    const original = await app.run(exact);
    const answer = await app.run(command("update_draft", { startTime: "四點" }));
    assert.equal(answer.type, "draft_clarification");
    assert.equal(app.current().status, "COLLECTING");
    assert.equal(app.current().payload.startTime, instant("15:00"));
    assert.equal(app.current().payload.durationMinutes, 120);
    assert.equal(app.current().payload.pendingClarification.kind, "start_change");
    assert.equal(app.query.mock.callCount(), 1);
    const revised = await app.run(command("resolve_ambiguity", { resolution }));
    assert.deepEqual(revised.range, range("16:00", end));
    assert.ok(revised.version > original.version);
    assert.equal(app.query.mock.callCount(), 2);
    assert.equal(app.current().payload.pendingClarification, undefined);
  }
});

test("整體平移、明確新起訖及明確新開始與時長均重新驗證", async (t) => {
  for (const [fields, end] of [
    [{ shiftText: "一小時", shiftDirection: "later" }, "18:00"],
    [{ startTime: "四點", endTime: "五點" }, "17:00"],
    [{ startTime: "四點", durationText: "兩個小時" }, "18:00"],
  ]) {
    const app = fixture(t);
    const old = await app.run(exact);
    const revised = await app.run(command("update_draft", fields));
    assert.deepEqual(revised.range, range("16:00", end));
    assert.ok(revised.version > old.version);
    assert.equal(app.query.mock.callCount(), 2);
    assert.equal((await app.run(command("confirm_draft", { versionText: `版本 ${old.version}` }))).reason, "stale");
  }
});

test("缺少早晚時先釐清，同一草稿可補上下午；不接受跨日草稿", async (t) => {
  const app = fixture(t);
  const uncertain = await app.run(command("create_event", { title: "讀書", startTime: "四點", durationText: "兩小時" }, "明天"));
  assert.equal(uncertain.type, "draft_clarification");
  assert.equal(app.query.mock.callCount(), 0);
  assert.deepEqual((await app.run(command("update_draft", { dayPeriod: "下午" }))).range, range("16:00", "18:00"));
  const overnight = fixture(t);
  const rejected = await overnight.run(command("create_event", { title: "讀書", startTime: "23:00", durationText: "兩小時" }, "明天"));
  assert.equal(rejected.type, "draft_clarification");
  assert.equal(overnight.query.mock.callCount(), 0);
});

test("插入查詢不更新草稿，獨立寫入不覆蓋，取消與逾時後不能續用", async (t) => {
  const app = fixture(t);
  await app.run(preference);
  const before = app.current();
  const query = await app.run({ intent: "query_events", range: range("12:00", "18:00") });
  assert.equal(query.type, "query_result");
  assert.deepEqual(app.current(), before);
  assert.equal((await app.run(command("new_operation"))).reason, "blocked");
  assert.equal((await app.run(exact)).reason, "blocked");
  assert.equal((await app.run(command("cancel_draft"), before, { ...owner, channelId: "another" })).reason, "other_channel");
  assert.equal((await app.run(command("cancel_draft"))).reason, "cancelled");
  assert.equal(app.repository.get(before.id).status, "CANCELLED");
  assert.equal((await app.run(command("select_slot", { startTime: "15:00" }))).reason, "inactive");
  await app.run(preference);
  const overdue = app.current();
  app.advance(300_000);
  assert.equal((await app.run(command("update_draft", { title: "改名" }))).reason, "inactive");
  app.pending.expireDue();
  assert.equal(app.repository.get(overdue.id).status, "EXPIRED");
});

test("HTTP 與單一日曆 FreeBusy 錯誤皆不產生空檔或確認摘要", async (t) => {
  const app = fixture(t);
  app.fail(new Error("Mock Google error"));
  assert.deepEqual(await app.run(preference), { type: "error", source: "calendar" });
  assert.equal(app.current().payload.candidateSlots, undefined);
  const error = new CalendarService(new GoogleCalendarClient({}, {
    async query() { return { data: { calendars: { primary: { busy: [], errors: [{ reason: "notFound" }] } } } }; },
  }), "primary");
  await assert.rejects(error.findAvailableSlots(range("12:00", "18:00"), 120), { code: "API" });
});

test("自然語言 Handler 整合 Parser、Calendar、Pending Action 和確認摘要，API 只有讀取", async (t) => {
  const app = fixture(t);
  const sequence = [
    { intent: "create_event", dateText: "明天", fields: { title: "讀 paper", dayPeriod: "下午", durationText: "兩小時" } },
    { intent: "select_slot", dateText: "", fields: { startTime: "三點半" } },
    { intent: "confirm_draft", dateText: "" },
  ];
  const llm = { async generateJson() { return sequence.shift(); } };
  const send = t.mock.fn(async () => {});
  const handler = createMessageHandler(zone, new LlmParser(llm, "parser"), app.workflow, new ResponseGenerator(llm, "writer"), app.repository);
  for (const text of ["幫我安排明天下午兩小時讀 paper", "三點半", "確認"]) {
    await handler({ ...owner, text, receivedAt: now }, send);
  }
  assert.match(send.mock.calls[0].arguments[0], /可容納 2 小時/);
  assert.match(send.mock.calls[1].arguments[0], /讀 paper[\s\S]*2026年12月15日 15:30 ～ 17:30/);
  assert.match(send.mock.calls[2].arguments[0], /保留待確認草稿/);
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  assert.equal(app.current().executionResult, null);
  assert.equal(app.query.mock.callCount(), 2);
  assert.equal(app.list.mock.callCount(), 0);
});

test("Parser 拒絕未出現在原訊息的欄位及未知欄位", async () => {
  const input = { currentMessage: "幫我安排明天讀書", now, timezone: zone };
  for (const fields of [{ title: "不是原文" }, { startTime: "00:00" }, { custom: "明天" }, { endTime: null }]) {
    const parser = new LlmParser({ async generateJson() { return { intent: "create_event", dateText: "明天", fields }; } }, "parser");
    await assert.rejects(() => parser.parse(input));
  }
});

test("回放 Gemini 新增回應：可從有時長插在中間的原文驗證標題", async (t) => {
  const app = fixture(t);
  const llm = { async generateJson() {
    return {
      intent: "create_event", dateText: "明天",
      fields: { title: "讀 paper", startTime: "下午一點", durationText: "兩個小時", dayPeriod: "下午" },
    };
  } };
  const handle = createMessageHandler(zone, new LlmParser(llm, "parser"), app.workflow,
    new ResponseGenerator(), app.repository);
  const notify = t.mock.fn(async () => {});
  await handle({ ...owner, receivedAt: now, text: "幫我安排明天下午一點讀兩個小時的 paper" }, notify);
  assert.match(notify.mock.calls[0].arguments[0], /讀 paper[\s\S]*13:00 ～ 15:00/);
  assert.equal(app.current().status, "AWAITING_CONFIRMATION");
  assert.equal(app.query.mock.callCount(), 1);
  const inventedTitle = new LlmParser({ async generateJson() {
    return { intent: "create_event", dateText: "明天", fields: { title: "寫 paper", durationText: "兩個小時" } };
  } }, "parser");
  await assert.rejects(() => inventedTitle.parse({
    currentMessage: "幫我安排明天下午一點讀兩個小時的 paper", now, timezone: zone,
  }), { message: "Calendar draft field lacks original text." });
});

test("同一句移除已核實的時長後，讀paper 與讀 paper 均為合法標題", async () => {
  const currentMessage = "幫我安排明天15:00讀120分鐘paper";
  for (const title of ["讀paper", "讀 paper"]) {
    const parser = new LlmParser({ async generateJson() {
      return { intent: "create_event", dateText: "明天", fields: { title, startTime: "15:00", durationText: "120分鐘" } };
    } }, "parser");
    const parsed = await parser.parse({ currentMessage, now, timezone: zone });
    assert.equal(parsed.fields.title, title);
  }
});

const controlledCreateCases = [
  ["明天與數字起訖", "幫我安排明天15:00到17:00讀paper", "明天",
    { title: "讀paper", startTime: "15:00", endTime: "17:00" }, "15:00", "17:00"],
  ["絕對日期與中文起訖", "幫我安排2026-12-15下午三點到五點讀paper", "2026-12-15",
    { title: "讀paper", startTime: "下午三點", endTime: "五點", dayPeriod: "下午" }, "15:00", "17:00"],
  ["開始時間與數字時長", "幫我安排2026-12-15 15:00讀120分鐘paper", "2026-12-15",
    { title: "讀paper", startTime: "15:00", durationText: "120分鐘" }, "15:00", "17:00"],
  ["開始時間與中文時長", "幫我安排2026-12-15 15:00讀兩個小時的paper", "2026-12-15",
    { title: "讀 paper", startTime: "15:00", durationText: "兩個小時" }, "15:00", "17:00"],
  ["相對日期、中文開始時間與中文時長", "幫我安排明天下午一點讀兩個小時的paper", "明天",
    { title: "讀 paper", startTime: "下午一點", durationText: "兩個小時", dayPeriod: "下午" }, "13:00", "15:00"],
  ["不同活動和時長，模型在移除時長後加空格", "請安排明天16:00設計半小時的logo", "明天",
    { title: "設計 logo", startTime: "16:00", durationText: "半小時" }, "16:00", "16:30"],
];

for (const [label, currentMessage, dateText, fields, start, end] of controlledCreateCases) {
  test(`控制變因：${label}`, async (t) => {
    const app = fixture(t);
    const parser = new LlmParser({ async generateJson() {
      return { intent: "create_event", dateText, fields };
    } }, "parser");
    const parsed = await parser.parse({ currentMessage, now, timezone: zone });
    assert.deepEqual(parsed.fields, fields);
    const ready = await app.run(parsed);
    assert.equal(ready.type, "draft_ready");
    assert.equal(ready.title, fields.title);
    const expected = range(start, end);
    assert.deepEqual(ready.range, expected);
    assert.equal(app.current().payload.durationMinutes, durationMinutes(expected));
    assert.equal(app.current().status, "AWAITING_CONFIRMATION");
    assert.equal(app.query.mock.callCount(), 1);
  });
}

test("回放 Gemini 新增回應：只有標題的明確新增需求仍會保存草稿並追問日期", async (t) => {
  const app = fixture(t);
  const llm = { async generateJson() {
    return { intent: "needs_clarification", dateText: "", fields: { title: "讀 paper" } };
  } };
  const parser = new LlmParser(llm, "parser");
  const handle = createMessageHandler(zone, parser, app.workflow, new ResponseGenerator(), app.repository);
  const notify = t.mock.fn(async () => {});
  await handle({ ...owner, receivedAt: now, text: "幫我安排讀 paper 的行程" }, notify);
  assert.match(notify.mock.calls[0].arguments[0], /還需要日期/);
  assert.equal(app.current().status, "COLLECTING");
  assert.equal(app.current().payload.title, "讀 paper");
  assert.equal(app.query.mock.callCount(), 0);
  await assert.rejects(() => parser.parse({ currentMessage: "讀 paper 的行程有哪些", now, timezone: zone }));
});

test("回放 Gemini 新增回應：讀取 Pending Action 失敗與 Parser 失敗分開回覆", async (t) => {
  const parse = t.mock.fn();
  const handleParsed = t.mock.fn();
  const handle = createMessageHandler(zone, { parse }, { handleParsed }, new ResponseGenerator(), {
    findActive() { throw new Error("test-private-storage-error"); },
  });
  const notify = t.mock.fn(async () => {});
  await handle({ ...owner, receivedAt: now, text: "幫我安排讀 paper 的行程" }, notify);
  const [reply] = notify.mock.calls[0].arguments;
  assert.match(reply, /沒能處理行程草稿/);
  assert.doesNotMatch(reply, /解析|test-private/);
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(handleParsed.mock.callCount(), 0);
});

test("Calendar 往返期間取消草稿時，過期的查詢結果不能建立確認摘要", async (t) => {
  const app = fixture(t);
  let done;
  app.pause(() => new Promise((resolve) => { done = resolve; }));
  const inFlight = app.run(exact);
  const action = app.current();
  assert.equal((await app.run(command("cancel_draft"))).reason, "cancelled");
  done();
  assert.equal((await inFlight).reason, "stale");
  assert.equal(app.repository.get(action.id).status, "CANCELLED");
});

test("明確的獨立操作可防止 Gemini 誤將另一個新需求套到現有草稿", async () => {
  const parser = new LlmParser({ async generateJson() {
    return { intent: "update_draft", dateText: "", fields: { title: "開會" } };
  } }, "parser");
  const result = await parser.parse({ currentMessage: "另外安排開會", now, timezone: zone,
    activePendingAction: { actionType: "create", status: "COLLECTING" } });
  assert.equal(result.intent, "new_operation");
});

test("衝突搜尋無結果後調整時長，沿用同日暫行窗口重新搜尋", async (t) => {
  const app = fixture(t, [range("08:00", "15:00"), range("16:00", "22:00")]);
  const unavailable = await app.run(exact);
  assert.equal(unavailable.type, "draft_no_slots");
  assert.equal(app.current().payload.preferredTimeRange, undefined);
  const updated = await app.run(command("update_draft", { durationText: "一小時" }));
  assert.deepEqual(updated.slots, [range("15:00", "16:00")]);
});
