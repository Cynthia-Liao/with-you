import { randomUUID } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { LlmClient } from "../llm/client";
import { assemblePersonaPrompt, isPersonaId, personaIds, personaPromptVersion, type PersonaId } from "../llm/persona-prompt";
import { personaCases, selectPersonaCases, type EvaluationCase, type EvaluationContext } from "./persona-cases";

const requestOptions = { timeoutMs: 12_000, retries: 0 };
const generationConfiguration = {
  ...requestOptions,
  responseMimeType: "text/plain",
  automaticContinuation: false,
  httpAttempts: 1,
};

type Score = 0 | 1 | 2 | "N/A" | null;

interface EvaluationRecord {
  runId: string;
  promptVersion: string;
  personaId: PersonaId;
  caseId: string;
  sample: number;
  modelName: string;
  generationConfiguration: typeof generationConfiguration;
  inputContext: EvaluationContext;
  rawGeneratedResponse: string | null;
  error: string | null;
  manualReview: {
    hardGate: "NOT RUN" | "PENDING" | "PASS" | "FAIL";
    personaRecognition: Score;
    naturalness: Score;
    emotionalResponse: Score;
    actionGuidance: Score;
    situationalFit: Score;
    notes: string;
    nextChange: string;
  };
}

interface EvaluationOptions {
  personas: readonly PersonaId[];
  cases: readonly EvaluationCase[];
  repeat: number;
  modelName: string;
}

export async function* evaluatePersonas(
  client: Pick<LlmClient, "generateText">,
  { personas, cases, repeat, modelName }: EvaluationOptions,
): AsyncGenerator<EvaluationRecord> {
  const runId = randomUUID();
  for (const { id, inputContext } of cases) {
    for (let sample = 1; sample <= repeat; sample++) {
      for (const personaId of personas) {
        const prompt = assemblePersonaPrompt(personaId);
        let rawGeneratedResponse: string | null = null;
        let error: string | null = null;
        try {
          rawGeneratedResponse = await client.generateText(modelName, prompt, inputContext, requestOptions);
          if (!rawGeneratedResponse?.trim()) error = "Gemini returned no non-whitespace response text.";
        } catch (cause) {
          error = cause instanceof Error ? cause.message : "Gemini request failed.";
        }
        yield {
          runId, promptVersion: personaPromptVersion, personaId, caseId: id, sample, modelName,
          generationConfiguration, inputContext, rawGeneratedResponse, error,
          manualReview: {
            hardGate: error ? "NOT RUN" : "PENDING",
            personaRecognition: null, naturalness: null, emotionalResponse: null,
            actionGuidance: null, situationalFit: null, notes: "", nextChange: "",
          },
        };
      }
    }
  }
}

function customContext(value: unknown, message?: string): EvaluationContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("--context-file must contain a JSON object.");
  }
  const data = value as Record<string, unknown>;
  const { scenario = "custom", knownContext = [], userMessage = null } = data;
  if (typeof scenario !== "string" || !scenario.trim() ||
      !Array.isArray(knownContext) || !knownContext.every((turn) => typeof turn === "string") ||
      (userMessage !== null && typeof userMessage !== "string")) {
    throw new Error("Context requires a non-empty scenario, an array of text in knownContext, and text or null in userMessage when provided.");
  }
  return { ...data, scenario, knownContext, userMessage: message ?? userMessage };
}

const help = `Usage: npm run --silent persona:evaluate -- [options]
  --persona <id|all>    ${personaIds.join(", ")}
  --case <id[,id]|all>  ${personaCases[0].id}–${personaCases.at(-1)!.id}
  --message <text>     Custom user message (overrides context-file userMessage)
  --context-file <path>  Custom synthetic context JSON, usable with --message
  --repeat <count>     Generations per persona/case pair (default 1)
  --output <path>      Write JSONL to a new file (default stdout)
  --list               List persona and case IDs without calling Gemini
  --help               Show this help without calling Gemini`;

async function createGeminiClient(apiKey: string): Promise<LlmClient> {
  const { GoogleGenAI } = await import("@google/genai");
  return new LlmClient(new GoogleGenAI({ apiKey, vertexai: false }).models);
}

export async function runPersonaCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  createClient: (apiKey: string) => Promise<Pick<LlmClient, "generateText">> = createGeminiClient,
): Promise<number> {
  const { values } = parseArgs({ args, options: {
    persona: { type: "string" }, case: { type: "string" }, message: { type: "string" },
    "context-file": { type: "string" }, repeat: { type: "string", default: "1" },
    output: { type: "string" }, list: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (values.list) {
    console.log(personaIds.join("\n"));
    for (const { id, inputContext } of personaCases) console.log(`${id}\t${inputContext.scenario}`);
    return 0;
  }

  const persona = values.persona;
  if (!persona || (persona !== "all" && !isPersonaId(persona))) {
    throw new Error("Choose a valid --persona (or all). Use --list to see the IDs.");
  }
  const personas = persona === "all" ? personaIds : [persona];
  const contextFile = values["context-file"];
  const useCustom = contextFile !== undefined || values.message !== undefined;
  if (useCustom === (values.case !== undefined)) {
    throw new Error("Choose either --case or custom input via --message and/or --context-file.");
  }
  const cases = useCustom
    ? [{ id: "CUSTOM", inputContext: customContext(
      contextFile === undefined ? {} : JSON.parse(await readFile(contextFile, "utf8")), values.message) }]
    : selectPersonaCases(values.case!);

  const repeat = Number(values.repeat);
  const count = cases.length * personas.length * repeat;
  if (!/^\d+$/.test(values.repeat) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("--repeat must be a positive integer within the safe generation count range.");
  }
  const apiKey = env.GEMINI_API_KEY?.trim();
  const modelName = env.GEMINI_GENERATOR_MODEL?.trim();
  if (!apiKey || apiKey === "your_gemini_api_key" || !modelName) {
    throw new Error("Set GEMINI_API_KEY and GEMINI_GENERATOR_MODEL.");
  }

  const client = await createClient(apiKey);
  const output = values.output === undefined ? undefined : await open(values.output, "wx", 0o600);
  let exitCode = 0;
  try {
    console.error(`Generating ${count} response(s) with ${modelName}.`);
    for await (const record of evaluatePersonas(client, { personas, cases, repeat, modelName })) {
      const line = JSON.stringify(record) + "\n";
      if (output) await output.writeFile(line);
      else await new Promise<void>((resolve, reject) => {
        process.stdout.write(line, (error) => error ? reject(error) : resolve());
      });
      if (record.error) exitCode = 1;
    }
  } finally {
    await output?.close();
  }
  return exitCode;
}

if (require.main === module) {
  void runPersonaCli(process.argv.slice(2), process.env).then((exitCode) => {
    process.exitCode = exitCode;
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Persona evaluation failed.");
    process.exitCode = 1;
  });
}
