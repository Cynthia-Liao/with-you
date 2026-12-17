import type { GoogleGenAI } from "@google/genai" with { "resolution-mode": "import" };
import { setTimeout as delay } from "node:timers/promises";

export interface LlmRequestOptions {
  timeoutMs?: number;
  retries?: number;
}

export class LlmClient {
  constructor(
    private readonly models: Pick<GoogleGenAI["models"], "generateContent">,
    private readonly timeoutMs = 12_000,
  ) {}

  async generateJson(model: string, prompt: string, input: object, schema: object, options?: LlmRequestOptions): Promise<unknown> {
    const response = await this.request(model, prompt, input, {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
    }, options);
    const usage = response.usageMetadata;
    if (usage) {
      console.info("Gemini token usage", {
        input: usage.promptTokenCount,
        output: usage.candidatesTokenCount,
        total: usage.totalTokenCount,
      });
    }
    try {
      return JSON.parse(response.text ?? "");
    } catch {
      throw new Error("Gemini returned invalid JSON.");
    }
  }

  async generateText(model: string, prompt: string, input: object, options?: LlmRequestOptions): Promise<string | null> {
    const response = await this.request(model, prompt, input, { responseMimeType: "text/plain" }, options);
    return response.text ?? null;
  }

  private async request(
    model: string,
    prompt: string,
    input: object,
    output: { responseMimeType: string; responseJsonSchema?: object },
    options?: LlmRequestOptions,
  ) {
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const retries = options?.retries ?? 1;
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        return await this.models.generateContent({
          model,
          contents: JSON.stringify(input),
          config: {
            systemInstruction: prompt,
            ...output,
            abortSignal: signal,
            ...(retries === 0 && { automaticContinuation: false }),
            httpOptions: { timeout: timeoutMs, retryOptions: { attempts: 1 } },
          },
        });
      } catch (error) {
        const status = (error as { status?: number })?.status;
        const retryable = signal.aborted || status === 408 || status === 429 ||
          status === 500 || status === 502 || status === 503 || status === 504;
        if (attempt >= retries || !retryable) {
          throw new Error(signal.aborted ? "Gemini request timed out." : "Gemini request failed.");
        }
        await delay(250);
      }
    }
  }
}
