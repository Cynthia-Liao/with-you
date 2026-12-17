const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { ButtonStyle, ChannelType, Client, Events } = require("discord.js");
const { registerInteractionListener, registerMessageListener } = require("../dist/discord/client");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { personaIds } = require("../dist/persona/definitions");
const { PersonaPreferenceService, PersonaPreferenceStorageError } = require("../dist/persona/preference-service");
const { Scheduler } = require("../dist/reminder/scheduler");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");
const { PersonaPreferenceRepository } = require("../dist/storage/persona-preference-repository");
const { ReminderRepository } = require("../dist/storage/reminder-repository");

const userId = "123456789012345678";
const otherUser = "234567890123456789";
const channelId = "345678901234567890";
const otherChannel = "456789012345678901";
const now = "2026-12-14T04:00:00.000Z";

function connect(t, path = ":memory:") {
  const database = new DatabaseClient(path);
  t.after(() => database.close());
  const repository = new PersonaPreferenceRepository(database);
  return { database, repository, preferences: new PersonaPreferenceService(repository) };
}

function discordFixture(t, preferences) {
  const client = new Client({ intents: [] });
  const calendarMessage = t.mock.fn(async () => {});
  const calendarButton = t.mock.fn(async () => {});
  registerMessageListener(client, userId, calendarMessage, undefined, preferences);
  registerInteractionListener(client, userId, calendarButton, undefined, preferences);
  const [onMessage] = client.listeners(Events.MessageCreate);
  const [onInteraction] = client.listeners(Events.InteractionCreate);
  const send = t.mock.fn(async () => {});
  const editReply = t.mock.fn(async () => {});
  const deferReply = t.mock.fn(async () => {});
  const message = (content, { authorId = userId, bot = false, source = channelId, type = ChannelType.GuildText } = {}) =>
    onMessage({ id: "mock-message", channelId: source, createdAt: new Date(now),
      author: { id: authorId, bot }, channel: { type, send }, content });
  const button = (customId, { authorId = userId, bot = false, source = channelId, type = ChannelType.GuildText } = {}) =>
    onInteraction({ isButton: () => true, customId, user: { id: authorId, bot },
      channelId: source, channel: { type }, deferReply, editReply });
  return { message, button, send, deferReply, editReply, calendarMessage, calendarButton };
}

test("preferences default without inserting and upsert only valid changes per user", (t) => {
  const { database, repository, preferences } = connect(t);
  assert.equal(preferences.getDefaultPersonaId(), "neutral");
  assert.equal(preferences.getCurrentPersonaId(userId), "neutral");
  assert.deepEqual(database.all("SELECT * FROM persona_preferences"), []);
  assert.deepEqual(preferences.listOptions().map(({ id }) => id), personaIds);

  for (const id of personaIds) {
    assert.equal(preferences.setPersona(userId, id), id);
    assert.equal(preferences.getCurrentPersonaId(userId), id);
  }
  database.run("UPDATE persona_preferences SET updated_at = ? WHERE user_id = ?", now, userId);
  preferences.setPersona(userId, "affectionate_junior");
  assert.equal(database.all("SELECT updated_at FROM persona_preferences")[0].updated_at, now);
  assert.equal(preferences.setPersona(userId, "toString"), undefined);
  assert.throws(() => repository.save(userId, "unsupported"), /Invalid persona ID/);
  assert.equal(preferences.getCurrentPersonaId(userId), "affectionate_junior");
  assert.equal(preferences.getCurrentPersonaId(otherUser), "neutral");
  preferences.setPersona(otherUser, "gentle_senior");
  assert.equal(preferences.getCurrentPersonaId(otherUser), "gentle_senior");
  assert.equal(preferences.getCurrentPersonaId(userId), "affectionate_junior");
  assert.equal(database.all("SELECT * FROM persona_preferences").length, 2);
});

test("unsupported stored preference is reported and preserved while reading the default", (t) => {
  const { database, preferences } = connect(t);
  const warn = t.mock.method(console, "warn", () => {});
  database.run("INSERT INTO persona_preferences VALUES (?, ?, ?)", userId, "retired_persona", now);
  const initial = database.all("SELECT * FROM persona_preferences");
  assert.equal(preferences.getCurrentPersonaId(userId), "neutral");
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(database.all("SELECT * FROM persona_preferences"), initial);
  assert.equal(preferences.setPersona(userId, "gentle_senior"), "gentle_senior");
  assert.equal(preferences.getCurrentPersonaId(userId), "gentle_senior");
});

test("adding the table to a V1 database preserves records and preferences survive restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "with-you-t12-"));
  const path = join(dir, "test.sqlite");
  const { database } = connect(t, path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Remove the empty T12 table from this fixture to simulate a V1 file.
  database.run("DROP TABLE persona_preferences");
  const pending = new PendingActionWorkflow(new PendingActionRepository(database), () => new Date(now));
  const action = pending.create({ userId, channelId }, { actionType: "create", payload: { title: "測試草稿" } });
  const key = { calendarId: "test", eventId: "fixture", eventStartTime: now, reminderType: "AT_START" };
  const reminder = new ReminderRepository(database).savePending(key, now);
  database.close();

  const upgraded = connect(t, path);
  assert.equal(upgraded.preferences.getCurrentPersonaId(userId), "neutral");
  upgraded.preferences.setPersona(userId, "gentle_senior");
  upgraded.database.close();

  const restarted = connect(t, path);
  assert.equal(restarted.preferences.getCurrentPersonaId(userId), "gentle_senior");
  assert.deepEqual(new PendingActionRepository(restarted.database).get(action.id), action);
  assert.deepEqual(new ReminderRepository(restarted.database).findByKey(key), reminder);
});

test("Discord routes the persona menu, all persona buttons and text settings without calling Calendar handlers", async (t) => {
  const { database, preferences } = connect(t);
  const ui = discordFixture(t, preferences);
  const pending = new PendingActionRepository(database);
  const workflow = new PendingActionWorkflow(pending, () => new Date(now));
  const draft = workflow.create({ userId, channelId }, { actionType: "create", payload: { title: "保留草稿" } });
  const reminders = new ReminderRepository(database);
  const key = { calendarId: "test", eventId: "fixture", eventStartTime: now, reminderType: "AT_START" };
  const reminder = reminders.savePending(key, now);
  const scheduler = new Scheduler();
  t.after(() => scheduler.close());
  scheduler.schedule(reminder.id, Date.now() + 60_000, async () => {});

  await ui.message("!persona");
  const [menu] = ui.send.mock.calls[0].arguments;
  assert.match(menu.content, /目前.*標準管家/);
  const [row] = menu.components;
  const buttons = row.toJSON().components;
  assert.deepEqual(buttons.map(({ label }) => label), ["標準管家", "溫柔哥哥", "撒嬌小狗"]);
  assert.deepEqual(buttons.map(({ style }) => style), [ButtonStyle.Primary, ButtonStyle.Secondary, ButtonStyle.Secondary]);
  for (const [index, { custom_id, label }] of buttons.entries()) {
    await ui.button(custom_id);
    assert.equal(preferences.getCurrentPersonaId(userId), personaIds[index]);
    assert.equal(ui.editReply.mock.calls.at(-1).arguments[0].content, `已切換為${label}。`);
  }
  await ui.message("!persona", { source: otherChannel });
  assert.match(ui.send.mock.calls.at(-1).arguments[0].content, /目前.*撒嬌小狗/);
  for (const id of personaIds) {
    await ui.message(`!persona ${id}`, { source: otherChannel });
    assert.equal(preferences.getCurrentPersonaId(userId), id);
  }
  for (const invalid of ["!persona retired_persona", "!persona neutral extra", "!persona_neutral"]) {
    await ui.message(invalid);
    assert.match(ui.send.mock.calls.at(-1).arguments[0].content, /無法辨識/);
    assert.equal(preferences.getCurrentPersonaId(userId), "affectionate_junior");
  }
  assert.equal(ui.calendarMessage.mock.callCount(), 0);
  assert.equal(ui.calendarButton.mock.callCount(), 0);
  assert.deepEqual(pending.findActive(userId), draft);
  assert.deepEqual(reminders.findByKey(key), reminder);
  assert.equal(scheduler.has(reminder.id), true);

  await ui.message("今天的行程");
  await ui.button("calendar-create:confirm:12345678-1234-1234-1234-123456789abc:1");
  assert.equal(ui.calendarMessage.mock.callCount(), 1);
  assert.equal(ui.calendarButton.mock.callCount(), 1);
});

test("Discord denies unauthorized users, bot authors, non-text channels and buttons for another owner", async (t) => {
  const { preferences } = connect(t);
  const ui = discordFixture(t, preferences);
  const read = t.mock.method(preferences, "getCurrentPersonaId");
  const save = t.mock.method(preferences, "setPersona");
  for (const auth of [{ authorId: otherUser }, { bot: true }, { type: ChannelType.DM }, { type: ChannelType.PublicThread }]) {
    await ui.message("!persona", auth);
    await ui.message("!persona gentle_senior", auth);
    await ui.button(`persona:${userId}:gentle_senior`, auth);
  }
  await ui.button(`persona:${otherUser}:gentle_senior`);
  await ui.button(`persona:${userId}:gentle_senior:extra`);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(ui.send.mock.callCount(), 0);
  assert.equal(ui.deferReply.mock.callCount(), 0);
  assert.equal(ui.calendarMessage.mock.callCount(), 0);
  assert.equal(ui.calendarButton.mock.callCount(), 0);
});

test("storage failures preserve the previous value and Discord never claims a successful switch", async (t) => {
  const { database, preferences } = connect(t);
  const ui = discordFixture(t, preferences);
  const log = t.mock.method(console, "error", () => {});
  preferences.setPersona(userId, "neutral");
  database.run(`CREATE TRIGGER reject_preference_update BEFORE UPDATE ON persona_preferences
    BEGIN SELECT RAISE(ABORT, 'test write rejection'); END`);
  assert.throws(() => preferences.setPersona(userId, "gentle_senior"), PersonaPreferenceStorageError);
  await ui.message("!persona gentle_senior");
  assert.match(ui.send.mock.calls.at(-1).arguments[0].content, /無法儲存/);
  await ui.button(`persona:${userId}:affectionate_junior`);
  assert.match(ui.editReply.mock.calls.at(-1).arguments[0].content, /無法儲存/);
  assert.equal(preferences.getCurrentPersonaId(userId), "neutral");
  database.close();
  assert.throws(() => preferences.getCurrentPersonaId(userId), PersonaPreferenceStorageError);
  await ui.message("!persona");
  assert.match(ui.send.mock.calls.at(-1).arguments[0].content, /無法讀取/);
  assert.equal(ui.send.mock.calls.at(-1).arguments[0].components, undefined);
  assert.equal(log.mock.callCount(), 3);
});
