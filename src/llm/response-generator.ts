import { Temporal } from "@js-temporal/polyfill";
import type { ResponseContext } from "../query/types";
import type { LlmClient } from "./client";
import { responsePrompt } from "./response-prompt";

const eventOpenings = ["這段期間的行程如下。", "幫你查到了，行程如下。"];
const emptyOpenings = ["這段期間沒有定時行程。", "查過了，這段期間沒有定時行程。"];

export class ResponseGenerator {
  constructor(private readonly client: Pick<LlmClient, "generateJson">, private readonly model: string) {}

  async generate(context: ResponseContext): Promise<string> {
    switch (context.type) {
      case "clarification":
        return context.reason === "date"
          ? "你想查哪一天或哪個日期區間的行程呢？"
          : "你想查行事曆嗎？可以告訴我你想查的日期或日期區間。";
      case "unsupported":
        return "目前可以查詢指定日期的行程。你可以問「明天有什麼行程？」";
      case "error":
        return context.source === "calendar"
          ? "這次沒能讀取 Google Calendar，請稍後再試。"
          : "這次沒能解析你的訊息，可以再試一次嗎？";
      case "query_result":
        return this.generateQueryResult(context);
    }
  }

  private async generateQueryResult(context: Extract<ResponseContext, { type: "query_result" }>): Promise<string> {
    const hasEvents = context.events.length > 0;
    const options = hasEvents ? eventOpenings : emptyOpenings;
    let opening = options[0];
    try {
      const result = await this.client.generateJson(this.model, responsePrompt, {
        result: hasEvents ? "has_events" : "empty",
      }, {
        type: "object",
        properties: { opening: { type: "string", enum: options } },
        required: ["opening"],
        additionalProperties: false,
      });
      if (result && typeof result === "object" && Object.keys(result).length === 1 &&
          "opening" in result && typeof result.opening === "string" && options.includes(result.opening)) {
        opening = result.opening;
      }
    } catch {
      // Use the default opening if Gemini is unavailable.
    }

    const { range, timezone } = context;
    const first = Temporal.Instant.from(range.start).toZonedDateTimeISO(timezone).toPlainDate().toString();
    const last = Temporal.Instant.from(range.end).subtract({ milliseconds: 1 })
      .toZonedDateTimeISO(timezone).toPlainDate().toString();
    const dates = first === last ? first : `${first} 至 ${last}`;
    const lines = context.events.map((event) =>
      `- ${formatTime(event.startTime, timezone)} ～ ${formatTime(event.endTime, timezone)} ｜ ${literalTitle(event.title)}`);
    return [opening, `${dates}（${timezone}）`, ...lines].join("\n");
  }
}

function formatTime(time: string, timezone: string): string {
  return Temporal.Instant.from(time).toZonedDateTimeISO(timezone)
    .toString({ timeZoneName: "never" }).replace("T", " ");
}

function literalTitle(title: string): string {
  return (title || "（無標題）").replace(/[\r\n]/g, " ").replace(/[\\`*_{}\[\]()~|<>]/g, "\\$&");
}
