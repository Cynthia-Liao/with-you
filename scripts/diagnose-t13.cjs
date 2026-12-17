const { LlmClient } = require("../dist/llm/client");
const { LlmParser } = require("../dist/llm/parser");
const { ResponseGenerator } = require("../dist/llm/response-generator");
const { personaIds } = require("../dist/persona/definitions");
const { responsePlan, inspectModelReply } = require("../dist/llm/response-plan");
const { PendingActionWorkflow } = require("../dist/pending/workflow");
const { PersonaPreferenceService } = require("../dist/persona/preference-service");
const { ActionSwitchWorkflow } = require("../dist/query/action-switch-workflow");
const { ConfirmationWorkflow } = require("../dist/query/confirmation-workflow");
const { CreateEventWorkflow } = require("../dist/query/create-workflow");
const { DeleteEventWorkflow } = require("../dist/query/delete-workflow");
const { createMessageHandler } = require("../dist/query/message-handler");
const { WorkflowManager } = require("../dist/query/workflow-manager");
const { DatabaseClient } = require("../dist/storage/database-client");
const { PendingActionRepository } = require("../dist/storage/pending-action-repository");
const { PersonaPreferenceRepository } = require("../dist/storage/persona-preference-repository");

const messages = ["今日行程", "幫我安排明天看論文", "七點", "早上", "早上七點幫我安排論文"];
const mockParser = [
  { intent: "query_events", dateText: "今日" },
  { intent: "create_event", dateText: "明天", fields: { title: "看論文" } },
  { intent: "update_draft", dateText: "", fields: { startTime: "七點" } },
  { intent: "update_draft", dateText: "", fields: { dayPeriod: "早上" } },
  { intent: "update_draft", dateText: "", fields: { startTime: "早上七點" } },
];
const mockResponse = [
  { response: "{{days}}沒有定時行程。" },
  { response: "姐姐，想安排幾點呢？" },
  { response: "姐姐說的是{{first}}，還是{{second}}呀？" },
  { response: "{{start}}開始的話，預計進行多久呀？" },
  { response: "姐姐，{{start}}開始的話，想安排多久呢？" },
];

// Independent audit of the keywords used by the current schemas. This never gates either request.
function schemaIssues(value, schema, path = "$") {
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.type && type !== schema.type) return [`${path}: expected ${schema.type}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${path}: enum mismatch`];
  if (type !== "object" || !schema.properties) return [];
  const errors = (schema.required ?? []).filter((key) => !Object.hasOwn(value, key)).map((key) => `${path}.${key}: required`);
  for (const [key, field] of Object.entries(value)) {
    if (Object.hasOwn(schema.properties, key)) errors.push(...schemaIssues(field, schema.properties[key], `${path}.${key}`));
    else if (schema.additionalProperties === false) errors.push(`${path}.${key}: unexpected field`);
  }
  return errors;
}

function inspectRaw(rawText, schema) {
  try {
    return { schemaCheck: schemaIssues(JSON.parse(rawText), schema) };
  } catch {
    return { schemaCheck: null, jsonError: rawText ? "invalid_json" : "no_text" };
  }
}

async function run(live) {
  const env = process.env;
  const parserModel = live ? env.GEMINI_PARSER_MODEL?.trim() : "fixture-parser";
  const responseModel = live ? env.GEMINI_GENERATOR_MODEL?.trim() : "fixture-generator";
  let models;
  if (live) {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === "your_gemini_api_key" || !parserModel || !responseModel) {
      throw new Error("Set GEMINI_API_KEY, GEMINI_PARSER_MODEL and GEMINI_GENERATOR_MODEL.");
    }
    const { GoogleGenAI } = await import("@google/genai");
    models = new GoogleGenAI({ apiKey, vertexai: false }).models;
  }
  console.info = console.error;

  const db = new DatabaseClient(":memory:");
  try {
    const repository = new PendingActionRepository(db);
    const preference = new PersonaPreferenceService(new PersonaPreferenceRepository(db));
    const userId = "synthetic-user";
    const timezone = (live && env.APP_TIMEZONE?.trim()) || "Asia/Taipei";
    preference.setPersona(userId, "affectionate_junior");
    const pending = new PendingActionWorkflow(repository);
    let trace;
    const client = (kind) => new LlmClient({
      async generateContent(request) {
        const { config } = request;
        const entry = {
          model: request.model, input: JSON.parse(request.contents),
          systemPrompt: config.systemInstruction, schema: config.responseJsonSchema,
        };
        trace[kind].attempts.push(entry);
        try {
          const response = models ? await models.generateContent(request) : {
            text: JSON.stringify((kind === "parser" ? mockParser : mockResponse)[trace.turn - 1] ?? {}),
          };
          entry.rawText = response.text ?? null;
          entry.finishReasons = response.candidates?.map(({ finishReason }) => finishReason);
          Object.assign(entry, inspectRaw(entry.rawText, entry.schema));
          return response;
        } catch (error) {
          entry.providerStatus = typeof error?.status === "number" ? error.status : null;
          throw error;
        }
      },
    });
    const parser = new LlmParser(client("parser"), parserModel);
    const responseClient = client("response");
    const generator = new ResponseGenerator({
      async generateJson(...args) {
        try {
          const result = await responseClient.generateJson(...args);
          trace.response.parsedModelOutput = result;
          return result;
        } catch (error) {
          trace.response.clientError = error.message;
          throw error;
        }
      },
    }, responseModel, preference, true);
    const calendar = {
      async listEvents() { trace.calendarReads.push("listEvents"); return []; },
      async checkConflict() { trace.calendarReads.push("checkConflict"); return []; },
      async findAvailableSlots() { trace.calendarReads.push("findAvailableSlots"); return { slots: [], busy: [] }; },
      async searchEventsForDelete() { trace.calendarReads.push("searchEventsForDelete"); return []; },
    };
    // Use the production routing classes with a read-only stub and no Calendar SDK.
    const getCalendar = async () => calendar;
    const create = new CreateEventWorkflow(calendar, pending);
    const deletes = new DeleteEventWorkflow(getCalendar, pending, repository);
    const switching = new ActionSwitchWorkflow(userId, pending, create, deletes);
    const confirmation = new ConfirmationWorkflow(userId, repository, pending, getCalendar, create, undefined, deletes);
    const workflow = new WorkflowManager(calendar, create, confirmation, deletes, switching, () => false);
    const messageHandler = createMessageHandler(timezone, {
      async parse(input) {
        trace.parser.context = input;
        try {
          const result = await parser.parse(input);
          trace.parser.localResult = result;
          return result;
        } catch (error) {
          trace.parser.error = error.message;
          trace.parser.failureStage = error.message.startsWith("Gemini ") ? "gemini_or_json" : "local_parser_validation";
          throw error;
        }
      },
    }, {
      async handleParsed(...args) {
        trace.workflowEntered = true;
        return workflow.handleParsed(...args);
      },
    }, {
      async generate(context, audience) {
        trace.response.context = context;
        trace.response.selectedPersona = preference.getCurrentPersonaId(userId);
        const now = audience.now ?? Date.now();
        const plan = responsePlan(context, audience.detailedQuery ?? false, now);
        const final = await generator.generate(context, { ...audience, now });
        const generated = trace.response.parsedModelOutput;
        const result = plan && inspectModelReply(generated, plan);
        const accepted = result && "response" in result;
        trace.response.validation = !plan || trace.response.clientError ? "not_run" : accepted ? "accepted" : "rejected";
        trace.response.path = !plan ? "fixed" : accepted ? "generated" : "fallback";
        trace.response.fallbackReason = !plan || accepted ? null : trace.response.clientError ?? result.reason;
        trace.response.llmCallCount = trace.response.attempts.length;
        return final;
      },
    }, repository);

    const snapshot = () => {
      const action = repository.findActive(userId);
      return action ? { status: action.status, version: action.version, expiresAt: action.expiresAt, payload: action.payload } : null;
    };
    for (const [index, text] of messages.entries()) {
      trace = { mode: live ? "live_synthetic" : "mock", turn: index + 1, text, before: snapshot(),
        parser: { attempts: [] }, response: { attempts: [] }, workflowEntered: false, calendarReads: [] };
      await messageHandler({ userId, channelId: "synthetic-channel", messageId: String(index), text,
        receivedAt: new Date().toISOString() }, async (content) => { trace.response.final = content; });
      trace.after = snapshot();
      console.log(JSON.stringify(trace));
    }
    if (!live) {
      const previous = { ...repository.findActive(userId).payload, startTime: undefined, timeHints: { startTime: "七點" } };
      const probes = [];
      for (const [currentMessage, fields] of [
        ["早上", { dayPeriod: "早上" }],
        ["上午", { dayPeriod: "上午" }],
        ["早上七點幫我安排論文", { startTime: "早上七點" }],
        ["早上七點幫我安排論文", { startTime: "07:00" }],
      ]) {
        const candidate = { intent: "update_draft", dateText: "", fields };
        const isolatedParser = new LlmParser({ generateJson: async () => candidate }, parserModel);
        let parsed;
        try {
          parsed = await isolatedParser.parse({ currentMessage, now: new Date().toISOString(), timezone,
            activePendingAction: { actionType: "create", status: "COLLECTING" } });
          const { editDraft } = require("../dist/query/create-draft");
          probes.push({ currentMessage, candidate, parsed, draft: editDraft(previous, parsed.fields, "", new Date().toISOString(), timezone) });
        } catch (error) {
          probes.push({ currentMessage, candidate, error: error.message });
        }
      }
      console.log(JSON.stringify({ mode: "mock_probes", probes }));
    }
  } finally {
    db.close();
  }
}

async function sampleContract(kind) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_GENERATOR_MODEL?.trim();
  if (!apiKey || apiKey === "your_gemini_api_key" || !model) {
    throw new Error("Set GEMINI_API_KEY and GEMINI_GENERATOR_MODEL.");
  }
  const { GoogleGenAI } = await import("@google/genai");
  const sdk = new GoogleGenAI({ apiKey, vertexai: false });
  const context = kind === "--empty-live"
    ? { type: "query_result", timezone: "Asia/Taipei", events: [],
      range: { start: "2026-12-15T16:00:00Z", end: "2026-12-16T16:00:00Z" } }
    : { type: "draft_slots", timezone: "Asia/Taipei", duration: 60, version: 1, slots: [
      { start: "2026-12-16T05:00:00Z", end: "2026-12-16T06:30:00Z" },
      { start: "2026-12-16T08:00:00Z", end: "2026-12-16T10:00:00Z" },
    ] };
  const audience = { userId: "synthetic-user", now: Date.parse("2026-12-16T04:00:00Z") };
  const plan = responsePlan(context, false, audience.now);
  console.info = console.error;
  for (const persona of personaIds) {
    let raw = null;
    let providerError = null;
    let llmCallCount = 0;
    const client = new LlmClient({
      async generateContent(request) {
        llmCallCount++;
        try {
          const result = await sdk.models.generateContent(request);
          raw = result.text ?? null;
          return result;
        } catch (error) {
          const cause = error?.cause?.code;
          providerError = { status: typeof error?.status === "number" ? error.status : null,
            code: typeof cause === "string" && /^[A-Z0-9_]+$/.test(cause) ? cause : null };
          throw error;
        }
      },
    });
    const final = await new ResponseGenerator(client, model, { getCurrentPersonaId: () => persona }, true).generate(context, audience);
    let validation = "not_run";
    let fallbackReason = "no_model_text";
    if (providerError) fallbackReason = "request_failed";
    else if (raw !== null) {
      try {
        const result = inspectModelReply(JSON.parse(raw), plan);
        validation = "response" in result ? "accepted" : "rejected";
        fallbackReason = "reason" in result ? result.reason : null;
      } catch {
        fallbackReason = "invalid_json";
      }
    }
    console.log(JSON.stringify({ selectedPersona: persona, responseType: context.type, model,
      rawModelOutput: raw, validation, fallbackReason, providerError, finalResponse: final, llmCallCount }));
  }
}

const flag = process.argv[2];
if (process.argv.length > 3 || (flag && !["--live", "--empty-live", "--slots-live"].includes(flag))) {
  console.error("Usage: node --env-file-if-exists=.env scripts/diagnose-t13.cjs [--live|--empty-live|--slots-live]");
  process.exitCode = 1;
} else {
  (flag === "--empty-live" || flag === "--slots-live" ? sampleContract(flag) : run(flag === "--live")).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
