const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { CalendarService } = require("../dist/calendar/calendar-service");
const { GoogleCalendarClient } = require("../dist/calendar/google-calendar-client");
const { loadCalendarAuth } = require("../dist/calendar/oauth");

const range = { start: "2026-12-14T08:00:00+08:00", end: "2026-12-14T18:00:00+08:00" };
const googleRange = { timeMin: "2026-12-14T00:00:00.000Z", timeMax: "2026-12-14T10:00:00.000Z" };
const calendarId = "test-calendar";
const updated = "2026-12-12T08:30:00Z";
const early = {
  id: "early",
  summary: "Manual event",
  start: { dateTime: "2026-12-14T10:00:00+08:00" },
  end: { dateTime: "2026-12-14T11:00:00+08:00" },
  updated,
  extendedProperties: { shared: { createdBy: "ignore-this" } },
};
const late = {
  id: "late",
  summary: "Tagged event",
  start: { dateTime: "2026-12-14T03:00:00Z" },
  end: { dateTime: "2026-12-14T04:00:00Z" },
  updated,
  extendedProperties: { private: { createdBy: "discord-scheduler", eventType: "event", channelId: "test-channel" } },
};

function calendarService(list) {
  return new CalendarService(new GoogleCalendarClient({ list }), calendarId);
}

test("follows every page, including empty pages, and returns sorted normalized timed events", async (t) => {
  const list = t.mock.fn(async ({ pageToken }) => ({
    data: {
      first: { items: [late], nextPageToken: "empty" },
      empty: { nextPageToken: "last" },
      last: {
        items: [
          early,
          { id: "all-day", start: { date: "2026-12-14" }, end: { date: "2026-12-15" } },
          { ...early, id: "cancelled", status: "cancelled" },
          { ...early, id: "open-end", endTimeUnspecified: true },
        ],
      },
    }[pageToken ?? "first"],
  }));
  assert.deepEqual(await calendarService(list).listEvents(range), [
    {
      eventId: "early", calendarId, title: "Manual event",
      startTime: "2026-12-14T02:00:00.000Z", endTime: "2026-12-14T03:00:00.000Z",
      createdBy: null, eventType: null, channelId: null, updatedAt: "2026-12-12T08:30:00.000Z",
    },
    {
      eventId: "late", calendarId, title: "Tagged event",
      startTime: "2026-12-14T03:00:00.000Z", endTime: "2026-12-14T04:00:00.000Z",
      createdBy: "discord-scheduler", eventType: "event", channelId: "test-channel", updatedAt: "2026-12-12T08:30:00.000Z",
    },
  ]);
  assert.deepEqual(list.mock.calls.map(({ arguments: [params] }) => params),
    [undefined, "empty", "last"].map((pageToken) => ({
      calendarId, ...googleRange, singleEvents: true, showDeleted: false, timeZone: "UTC", pageToken,
    })),
  );
});

test("returns an empty array for a successful query with no events", async () => {
  assert.deepEqual(await calendarService(async () => ({ data: {} })).listEvents(range), []);
});

test("applies exact overlap boundaries when Google ignores fractional seconds", async (t) => {
  const start = "2026-12-14T00:00:00.100Z";
  const end = "2026-12-14T00:00:02.300Z";
  const list = t.mock.fn(async () => ({
    data: {
      items: [
        { ...early, id: "ends-at-start", start: { dateTime: "2026-12-13T23:00:00Z" }, end: { dateTime: start } },
        { ...early, id: "overlaps", start: { dateTime: "2026-12-14T00:00:02.200Z" }, end: { dateTime: end } },
        { ...early, id: "starts-at-end", start: { dateTime: end }, end: { dateTime: "2026-12-14T01:00:00Z" } },
      ],
    },
  }));
  assert.deepEqual((await calendarService(list).listEvents({ start, end })).map(({ eventId }) => eventId), ["overlaps"]);
  const [params] = list.mock.calls[0].arguments;
  assert.equal(params.timeMin, "2026-12-14T00:00:00.000Z");
  assert.equal(params.timeMax, "2026-12-14T00:00:03.000Z");
});

test("rejects invalid, missing-offset, inverted and zero-length ranges before querying", async (t) => {
  const list = t.mock.fn();
  const service = calendarService(list);
  for (const start of ["not-a-timestamp", "2026-02-30T08:00:00Z", "2026-12-14T08:00:00", range.end, "2026-12-15T00:00:00Z"]) {
    await assert.rejects(service.listEvents({ ...range, start }), { code: "RANGE" });
  }
  assert.equal(list.mock.callCount(), 0);
});

test("rejects a later-page API failure even after reading some valid events", async () => {
  const service = calendarService(async ({ pageToken }) => {
    if (pageToken) {
      throw Object.assign(new Error("mock-sensitive-payload"), { response: { status: 503 } });
    }
    return { data: { items: [early], nextPageToken: "next" } };
  });
  await assert.rejects(service.listEvents(range), {
    code: "API", message: "Google Calendar request failed. Check the connection or try again later.",
  });
});

test("classifies a revoked OAuth grant without exposing the SDK error", async () => {
  const service = calendarService(async () => {
    throw Object.assign(new Error("mock-sensitive-token"), { response: { status: 400, data: { error: "invalid_grant" } } });
  });
  await assert.rejects(service.listEvents(range), {
    code: "AUTH",
    message: "Google Calendar authorization failed. Check the OAuth credentials and run npm run calendar:authorize.",
  });
});

test("rejects repeated pagination tokens", async () => {
  const service = calendarService(async () => ({ data: { nextPageToken: "same-page" } }));
  await assert.rejects(service.listEvents(range), { code: "API", message: "Google Calendar returned a repeated page token." });
});

test("requires a saved refresh token and persists an SDK refresh while keeping that token", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "calendar-read-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = {
    calendarId,
    credentialsPath: join(directory, "credentials.json"),
    tokenPath: join(directory, "token.json"),
  };
  await writeFile(config.credentialsPath, JSON.stringify({
    installed: { client_id: "mock-client", client_secret: "mock-secret" },
  }));
  await assert.rejects(loadCalendarAuth(config), { code: "AUTH" });
  await writeFile(config.tokenPath, JSON.stringify({
    access_token: "old-access", refresh_token: "saved-refresh", expiry_date: Date.now() - 1_000,
  }));
  const auth = await loadCalendarAuth(config);
  const request = t.mock.method(auth.transporter, "request", async ({ data }) => {
    assert.equal(data.get("grant_type"), "refresh_token");
    assert.equal(data.get("refresh_token"), "saved-refresh");
    return { data: { access_token: "new-access", expires_in: 3600 } };
  });
  const before = Date.now();
  assert.equal((await auth.getAccessToken()).token, "new-access");
  assert.equal(request.mock.callCount(), 1);
  const saved = JSON.parse(await readFile(config.tokenPath, "utf8"));
  assert.equal(saved.access_token, "new-access");
  assert.equal(saved.refresh_token, "saved-refresh");
  assert.ok(saved.expiry_date > before);
  if (process.platform !== "win32") {
    assert.equal((await stat(config.tokenPath)).mode & 0o777, 0o600);
  }
  assert.equal((await loadCalendarAuth(config)).credentials.access_token, "new-access");
});
