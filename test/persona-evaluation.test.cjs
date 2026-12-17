const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");

const { LlmClient } = require("../dist/llm/client");
const { assemblePersonaPrompt, isPersonaId, personaIds, personaPromptVersion } = require("../dist/llm/persona-prompt");
const { personaCases, selectPersonaCases } = require("../dist/evaluation/persona-cases");
const { evaluatePersonas, runPersonaCli } = require("../dist/evaluation/persona-evaluation");

test("persona IDs select exactly the Shared Core and the corresponding v0.1 draft", () => {
  const doc = readFileSync(join(__dirname, "../docs/v2_lite_persona_prompts.md"), "utf8");
  const [, core, ...drafts] = [...doc.matchAll(/^```text\n([\s\S]*?)\n```$/gm)].map((match) => match[1]);
  assert.equal(personaPromptVersion, "v0.1");
  assert.deepEqual(personaIds, ["neutral", "gentle_senior", "affectionate_junior"]);
  for (const [index, id] of personaIds.entries()) {
    assert.equal(isPersonaId(id), true);
    assert.equal(assemblePersonaPrompt(id), core + "\n\n" + drafts[index]);
  }
  for (const invalid of ["toString", "__proto__", "all", "unknown"]) {
    assert.equal(isPersonaId(invalid), false);
    assert.throws(() => assemblePersonaPrompt(invalid), /Unknown persona/);
  }
});

test("documented fixtures load by case, set or all and isolate completion history", () => {
  const doc = readFileSync(join(__dirname, "../docs/v2_lite_persona_evaluation.md"), "utf8");
  const ids = [...doc.matchAll(/^\| (P\d+) \|/gm)].map((match) => match[1]);
  assert.equal(ids.length, 22);
  assert.deepEqual(personaCases.map(({ id }) => id), ids);
  assert.deepEqual(selectPersonaCases("all"), personaCases);
  assert.deepEqual(selectPersonaCases("P04"), [personaCases[3]]);
  assert.deepEqual(selectPersonaCases("P11, P10,P11").map(({ id }) => id), ["P11", "P10"]);
  assert.throws(() => selectPersonaCases("P01,invalid"), /Unknown case/);
  const [p10, p11] = selectPersonaCases("P10,P11").map(({ inputContext }) => inputContext);
  assert.deepEqual(p10.knownContext, []);
  assert.ok(p11.knownContext.length > 0);
  assert.deepEqual({ ...p11, knownContext: [] }, p10);
});

test("mock evaluation varies only the persona prompt, numbers repeated samples and retains errors", async () => {
  const calls = [];
  const raw = "  模擬文字\n\n";
  const client = {
    async generateText(...args) {
      calls.push(args);
      if (calls.length === 2) throw new Error("Gemini request failed.");
      return calls.length === 3 ? "" : raw;
    },
  };
  const cases = selectPersonaCases("P01,P20");
  const records = [];
  for await (const record of evaluatePersonas(client, { personas: personaIds, cases, repeat: 2, modelName: "mock-model" })) {
    records.push(record);
  }
  assert.equal(records.length, 12);
  assert.equal(new Set(records.map(({ runId }) => runId)).size, 1);
  for (const [index, record] of records.entries()) {
    const fixture = cases[Math.floor(index / 6)];
    assert.equal(record.caseId, fixture.id);
    assert.equal(record.sample, Math.floor(index / 3) % 2 + 1);
    assert.equal(record.personaId, personaIds[index % 3]);
    assert.deepEqual(record.inputContext, fixture.inputContext);
    assert.deepEqual(calls[index], ["mock-model", assemblePersonaPrompt(record.personaId), fixture.inputContext, {
      timeoutMs: 12000, retries: 0,
    }]);
    assert.deepEqual(record.generationConfiguration, records[0].generationConfiguration);
  }
  assert.equal(records[0].rawGeneratedResponse, raw);
  assert.equal(records[0].manualReview.hardGate, "PENDING");
  assert.equal(records[0].manualReview.actionGuidance, null);
  assert.equal(records[1].rawGeneratedResponse, null);
  assert.equal(records[1].error, "Gemini request failed.");
  assert.equal(records[1].manualReview.hardGate, "NOT RUN");
  assert.equal(records[2].rawGeneratedResponse, "");
  assert.match(records[2].error, /no non-whitespace/);
});

test("LLM client keeps structured requests and sends text without a response schema", async () => {
  const calls = [];
  const client = new LlmClient({
    async generateContent(request) {
      calls.push(request);
      return { text: request.config.responseMimeType === "application/json" ? '{"opening":"sample"}' : " raw\n" };
    },
  });
  const schema = { type: "object" };
  assert.deepEqual(await client.generateJson("model", "json", {}, schema), { opening: "sample" });
  assert.equal(await client.generateText("model", "text", { userMessage: "在嗎？" }, { retries: 0 }), " raw\n");
  assert.equal(calls[0].config.responseMimeType, "application/json");
  assert.equal(calls[0].config.responseJsonSchema, schema);
  assert.equal(calls[1].config.responseMimeType, "text/plain");
  assert.equal("responseJsonSchema" in calls[1].config, false);
  assert.equal(calls[1].config.automaticContinuation, false);
  assert.equal(calls[1].contents, '{"userMessage":"在嗎？"}');
});

test("CLI saves custom raw output as JSONL using a mock client", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "with-you-persona-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { GEMINI_API_KEY: " mock-key ", GEMINI_GENERATOR_MODEL: " mock-model " };
  let calls = 0;
  const createClient = async (apiKey) => {
    assert.equal(apiKey, "mock-key");
    return { async generateText(model) {
      assert.equal(model, "mock-model");
      calls++;
      return "  原始回覆\n";
    } };
  };
  const contextPath = join(dir, "context.json");
  writeFileSync(contextPath, JSON.stringify({ event: { title: "讀 paper" }, userMessage: "原輸入" }));
  const outputPath = join(dir, "result.jsonl");
  const args = ["--persona", "all", "--context-file", contextPath, "--message", "新輸入",
    "--output", outputPath];
  assert.equal(await runPersonaCli(args, env, createClient), 0);
  const contents = readFileSync(outputPath, "utf8");
  const records = contents.trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(records.map(({ personaId }) => personaId), personaIds);
  for (const record of records) {
    assert.equal(record.caseId, "CUSTOM");
    assert.equal(record.modelName, "mock-model");
    assert.deepEqual(record.inputContext, {
      event: { title: "讀 paper" }, userMessage: "新輸入", scenario: "custom", knownContext: [],
    });
    assert.equal(record.rawGeneratedResponse, "  原始回覆\n");
  }
  await assert.rejects(runPersonaCli(args, env, createClient), { code: "EEXIST" });
  assert.equal(calls, 3);
  assert.equal(readFileSync(outputPath, "utf8"), contents);
});
