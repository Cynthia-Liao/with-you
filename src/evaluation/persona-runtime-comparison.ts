import { Temporal } from "@js-temporal/polyfill";
import { LlmClient } from "../llm/client";
import { ResponseGenerator } from "../llm/response-generator";
import { assemblePersonaPrompt, personaIds } from "../llm/persona-prompt";
import { renderModelReply, responsePlan } from "../llm/response-plan";
import type { ResponseContext } from "../query/types";
import { selectPersonaCases } from "./persona-cases";

interface FixtureEvent {
  title: string;
  startLocal: string;
  endLocal: string;
}

async function main(caseId: string | undefined): Promise<void> {
  if (caseId !== "P03" && caseId !== "P16") {
    throw new Error("Choose P03 (query) or P16 (confirmation). Each comparison makes six Gemini requests.");
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_GENERATOR_MODEL?.trim();
  if (!apiKey || apiKey === "your_gemini_api_key" || !model) throw new Error("Set GEMINI_API_KEY and GEMINI_GENERATOR_MODEL.");
  const [fixture] = selectPersonaCases(caseId);
  const input = fixture.inputContext;
  const date = String(input.currentLocalDate);
  const timezone = String(input.timezone);
  const workflow = input.workflowResult as { events?: FixtureEvent[]; event?: FixtureEvent };
  const instant = (value: string) => Temporal.PlainDateTime.from(value).toZonedDateTime(timezone).toInstant();
  const toRange = (event: FixtureEvent) => ({
    start: instant(`${date}T${event.startLocal}`).toString(), end: instant(`${date}T${event.endLocal}`).toString(),
  });
  const day = Temporal.PlainDate.from(date);
  const now = instant(`${date}T12:00`).epochMilliseconds;
  const context: ResponseContext = caseId === "P03" ? {
    type: "query_result", timezone,
    range: { start: day.toZonedDateTime(timezone).toInstant().toString(),
      end: day.add({ days: 1 }).toZonedDateTime(timezone).toInstant().toString() },
    events: workflow.events!.map((event, index) => {
      const { start: startTime, end: endTime } = toRange(event);
      return { title: event.title, startTime, endTime, calendarId: "fixture", eventId: String(index),
        updatedAt: startTime, createdBy: null, eventType: null, channelId: null };
    }),
  } : {
    type: "draft_ready", timezone, title: workflow.event!.title, range: toRange(workflow.event!), actionId: "fixture", version: 1,
  };

  const { GoogleGenAI } = await import("@google/genai");
  const sdk = new GoogleGenAI({ apiKey, vertexai: false });
  const audience = { userId: "fixture", now };
  const plan = responsePlan(context, false, now)!;
  // Keep the comparison's stdout usable as JSONL when LlmClient logs usage.
  console.info = console.error;
  console.error(`Generating six responses with ${model} for synthetic case ${caseId}.`);
  for (const personaId of personaIds) {
    let t11: string | null = null;
    let t11Error: string | undefined;
    let runtimeRaw: string | null = null;
    let runtimeError: string | undefined;
    const client = new LlmClient(sdk.models);
    try {
      t11 = await client.generateText(model, assemblePersonaPrompt(personaId), input, { timeoutMs: 12000, retries: 0 });
    } catch {
      t11Error = "Gemini request failed.";
    }
    const capturedClient = new LlmClient({
      async generateContent(request) {
        try {
          const response = await sdk.models.generateContent(request);
          runtimeRaw = response.text ?? null;
          return response;
        } catch {
          runtimeError = "Gemini request failed.";
          throw new Error(runtimeError);
        }
      },
    });
    const generator = new ResponseGenerator(capturedClient, model, { getCurrentPersonaId: () => personaId }, true);
    const finalResponse = await generator.generate(context, audience);
    let validation = "invalid_json_or_no_text";
    if (runtimeError) validation = "request_failed";
    else if (runtimeRaw !== null) {
      try {
        validation = renderModelReply(JSON.parse(runtimeRaw), plan) === undefined ? "validation_failed" : "accepted";
      } catch {
        // Invalid JSON is already handled by the runtime fallback.
      }
    }
    console.log(JSON.stringify({ caseId, personaId, model, responseType: context.type, t11, t11Error,
      runtimeRaw, validation, fallbackReason: validation === "accepted" ? null : validation, finalResponse }));
  }
}

void main(process.argv[2]).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Comparison failed.");
  process.exitCode = 1;
});
