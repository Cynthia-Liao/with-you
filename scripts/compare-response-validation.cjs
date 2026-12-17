const { LlmClient } = require("../dist/llm/client");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { personaIds } = require("../dist/persona/definitions");

const timezone = "Asia/Taipei";
const now = Date.parse("2026-12-16T04:00:00Z");
const day = { start: "2026-12-15T16:00:00Z", end: "2026-12-16T16:00:00Z" };
const range = { start: "2026-12-16T06:00:00Z", end: "2026-12-16T07:00:00Z" };
const event = { title: "讀 paper", startTime: range.start, endTime: range.end, calendarId: "fixture",
  eventId: "fixture", updatedAt: range.start, createdBy: null, eventType: null, channelId: null };

// Each generated case uses the same fixture in both modes. These mock replies are never used by the bot.
const cases = {
  empty: [{ type: "query_result", timezone, range: day, events: [] },
    "{{days}}沒有定時行程。", "今天沒有定時行程。"],
  query: [{ type: "query_result", timezone, range: day, events: [event] },
    "{{days}}排了{{event1}}。", "今天下午 2 點有「讀 paper」。"],
  "missing-date": [{ type: "draft_missing", fields: ["日期"] }],
  "missing-start": [{ type: "draft_missing", fields: ["確切時間或偏好範圍"] }],
  "missing-duration": [{ type: "draft_missing", fields: ["結束時間或時長"], knownStart: { time: range.start, timezone } }],
  slots: [{ type: "draft_slots", timezone, slots: [range], duration: 60, version: 1 },
    "可安排{{duration}}。想選哪個編號？\n{{slots}}", "下午 2 到 3 點有一小時的空檔，你想選這段嗎？"],
  "invalid-selection": [{ type: "draft_notice", reason: "invalid_selection" },
    "這個時段放不下，想選哪個編號？", "這段時間排不下，可以回覆清單上的編號再試一次。"],
  confirmation: [{ type: "draft_ready", timezone, title: event.title, range, actionId: "fixture", version: 1 },
    "要新增{{event}}嗎？", "先核對這筆，時間合適的話再確認就好。"],
  created: [{ type: "event_created", timezone, event },
    "{{outcome}}{{event}}。", "行程處理好了。"],
  cancelled: [{ type: "draft_notice", reason: "cancelled" },
    "這次的操作已取消。", "知道了，這筆先到這裡。"],
  reminder: [{ type: "reminder", timezone, title: event.title, startTime: range.start, minutesUntilStart: 10,
    reminderType: "BEFORE_START" }, "{{timing}}就是{{event}}的開始時間（{{start}}）。", "再過 10 分鐘，下午 2 點要讀 paper 囉。"],
};

async function main(args) {
  const live = args[0] === "--live";
  const selected = live ? args.slice(1) : args;
  if ((live && !selected.length) || selected.some((key) => !Object.hasOwn(cases, key))) {
    throw new Error(`Usage: node scripts/compare-response-validation.cjs [--live] [${Object.keys(cases).join("|")}]…`);
  }
  const model = live ? process.env.GEMINI_GENERATOR_MODEL?.trim() : "fixture";
  let models;
  if (live) {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === "your_gemini_api_key" || !model) throw new Error("Set Gemini API key and Generator model.");
    const { GoogleGenAI } = await import("@google/genai");
    models = new GoogleGenAI({ apiKey, vertexai: false }).models;
  }

  console.info = console.error;
  for (const scenario of selected.length ? selected : Object.keys(cases)) {
    const [context, strictText, freeText] = cases[scenario];
    for (const persona of personaIds) {
      for (const contentValidation of [true, false]) {
        let rawOutput = null;
        let requestCount = 0;
        let providerStatus = null;
        const client = new LlmClient({
          async generateContent(request) {
            requestCount++;
            try {
              if (!models) {
                rawOutput = JSON.stringify({ response: contentValidation ? strictText : freeText });
                return { text: rawOutput };
              }
              const response = await models.generateContent(request);
              rawOutput = response.text ?? null;
              return response;
            } catch (error) {
              providerStatus = typeof error?.status === "number" ? error.status : null;
              throw error;
            }
          },
        });
        const generator = new ResponseGenerator(client, model, { getCurrentPersonaId: () => persona }, contentValidation);
        const reply = await generator.generateWithDetails(context, {
          userId: "synthetic", now: scenario === "reminder" ? Date.parse(range.start) - 10 * 60_000 : now,
        });
        console.log(JSON.stringify({ mode: live ? "live" : "mock", scenario, persona, contentValidation, model,
          rawOutput, requestCount, providerStatus, source: reply.source, usedFallback: reply.source === "fallback",
          fallbackReason: reply.fallbackReason ?? null, finalReply: reply.content }));
      }
    }
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
