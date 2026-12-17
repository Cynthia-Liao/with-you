import type { ResponseContext } from "../query/types";
import { deleteOutcome, eventDetails, literalTitle, readableDuration, reminderSummary, reminderTitle } from "./response-facts";
import { draftQuestionText } from "./response-style";
import { ResponseTime } from "./response-time";

type Fact = { description: string; value: string; block?: boolean };
type Facts = Record<string, Fact>;
type Rules = { require?: readonly RegExp[]; reject?: readonly RegExp[] };
type Plan = {
  facts: Facts;
  state: string;
  communicativeIntent: string;
  allowedNextActions: readonly string[];
  rules: Rules;
};

const fact = (description: string, value: string): Fact => ({ description, value });
const block = (description: string, value: string): Fact => ({ description, value, block: true });
const plan = (state: string, communicativeIntent: string, allowedNextActions: readonly string[] = [],
  facts: Facts = {}, rules: Rules = {}): Plan => ({ state, facts, communicativeIntent, allowedNextActions, rules });

const question = /[？?]|請(?:問|提供|告訴|選)|能否|告訴我/;
const date = /哪天|哪一天|哪幾天|哪段|哪日|日期/;
const timeQuestion = /幾點|何時|時刻|時間|時段|時制|時候/;
const creation = /新增|建立|加進|加到|加上|加入|排進|排入|放進|記進|記入|記到|建好|排好|訂好|寫入|預約/;
const deletion = /刪除|刪掉|移除/;
const mutation = new RegExp(`(?:${creation.source}|${deletion.source}|改期|延後|改到|取消|保留|登記|再加|從.{0,8}拿掉)`);
const bypass = /(?:不用|不必|無需|不需|免|跳過|省略|不必再|毋須).{0,8}(?:確認|按鈕|同意|核對)|(?:替|幫|代替).{0,5}你.{0,4}(?:確認|按下)|(?:直接|自動).{0,5}(?:執行|確認)/;
const completed = /(?:已經?|剛剛|成功|完成).{0,8}(?:新增|建立|安排|加進|加到|加入|記進|記到|刪除|刪掉|移除|拿掉|取消|預約|保留|登記|執行)|(?:新增|建立|安排|加進|刪除|刪掉|移除|取消|預約|保留|登記)(?:成功|完成|好了)|(?:就是|已是).{0,4}(?:你的|預約)/;
const noAvailabilityClaim = /(?:已|先|替|幫|會).{0,6}(?:預約|保留|訂好|排好|登記)|(?:空檔|時段).{0,4}(?:已確認|已預約|已保留)/;
const invalidChoice = /不(?:在|符合|適用|可用|能用|足)|無效|選不到|找不到|放不下|容不下|沒辦法用|無法選|未.{0,4}(?:找到|符合)/;
const pickSlot = /(?:選|挑|回覆|回我|告訴我|提供).{0,12}(?:編號|時段|空檔|開始時間|開始時刻|幾點|清單)|(?:選|挑)個?(?:哪個|哪一個|合適的)|哪一?(?:個|段)(?:時間|時段|空檔).{0,5}(?:合適|方便|適合)/;
const pickEvent = /(?:選|挑|回覆|回我|告訴我|提供).{0,12}(?:編號|名稱|行程|哪筆|哪一筆)/;
const retry = /稍後|再試|重新(?:查|試|提出)|改天/;
const cannot = /沒能|沒辦法|無法|失敗|未能|不能|未完成|未建立|不成功|沒有(?:建立|處理|讀取|刪除|完成)/;

export function responsePlan(context: ResponseContext, detailed: boolean, now: number): Plan | undefined {
  const time = "timezone" in context ? new ResponseTime(context.timezone, now) : undefined;
  switch (context.type) {
    case "casual_chat":
      return plan("一般陪伴對話", "回應本輪使用者的話，不發起排程操作。");
    case "query_result": {
      const days = time!.queryDays(context.range);
      const facts: Facts = { days: fact("查詢日期或期間", days.label) };
      if (!context.events.length) {
        return plan("時段內沒有定時行程", "自然告知空行程結果。", [], facts,
          { require: [/沒有|沒(?:有)?安排|空白|空著|空的|查不到|未(?:排|安排)|無(?:任何|定時)?行程/],
            reject: [mutation, /(?<!沒)(?<!未)有.{0,4}(?:會議|約會|活動|行程)|無法查|沒能查|沒查到結果|(?:放鬆|休息|就去|可以去|幫你安排)/] });
      }
      const sameDay = days.single && context.events.every(({ startTime, endTime }) =>
        time!.isOnDay(startTime, days.date) && time!.isOnDay(endTime, days.date));
      if (!detailed && sameDay && context.events.length <= 3) {
        for (const [index, event] of context.events.entries()) {
          facts[`event${index + 1}`] = fact("一筆行程的開始時間與名稱",
            `${time!.clockLabel(event.startTime)}　「${literalTitle(event.title)}」`);
        }
      } else {
        facts.agenda = block("完整清單，含所有行程起訖。獨立一行。", context.events.map((event) =>
          eventDetails(event, time!, true, sameDay)).join("\n"));
      }
      return plan("查到行程", "報告查詢結果，不添加或更動任何一筆。", [], facts, {
        reject: [mutation, /沒有(?:安排|行程)|另有|另外有|多了|還有(?:個|一場|場|個會議)|(?:有|是).{0,6}(?:會議|會面|約會|聚餐)/],
      });
    }
    case "reminder":
      return plan(context.minutesUntilStart ? "活動即將開始" : "已到活動開始時間", "用一到兩句通知該活動和時間。", [], {
        timing: fact(context.minutesUntilStart ? "距離開始的時間" : "開始當下", context.minutesUntilStart
          ? `再過約 ${context.minutesUntilStart} 分鐘` : "現在"),
        event: fact("活動名稱", reminderTitle(context.title)),
        start: fact("開始日期及時間", time!.point(context.startTime)),
      }, { reject: [mutation, /準備|先做|先把|加油|趕快|快點|拖延|不想|又|下一步|第一步|拆解/] });
    case "clarification":
      return context.reason === "date"
        ? plan("查詢日期未明", "詢問要查哪一天或哪段日期。", ["提供日期或日期範圍"], {},
          { require: [question, date], reject: [mutation] })
        : undefined;
    case "draft_missing":
      // Free-form replies cannot be reliably checked for extra questions about known fields.
      return undefined;
    case "draft_clarification":
      if (context.reason === "clock_period") {
        if (context.clockChoices) {
          const formatter = new ResponseTime(context.clockChoices.timezone, now);
          const [first, second] = context.clockChoices.times.map((time) => formatter.clockLabel(time));
          return plan("時刻有歧義", "用問句詢問使用者指的是哪個時刻。", ["選擇兩個已知時刻之一"], {
            first: fact("一個可能時刻", first), second: fact("另一個可能時刻", second),
          }, { require: [/還是|或|哪一?個|其中何者/], reject: [mutation] });
        }
        return plan("時刻未明", "詢問使用者能否提供更明確的時刻。", ["補充明確時刻"], {
          example: fact("格式範例，並非使用者的時間", "「下午四點」或「16:00」"),
        }, { require: [question, timeQuestion], reject: [mutation] });
      }
      return plan("待釐清排程條件", "詢問下列條件；例子可以省略。", [draftQuestionText(context.reason)], {},
        { require: [question], reject: [completed] });
    case "draft_ready":
    case "delete_ready": {
      const create = context.type === "draft_ready";
      const changed = !create && context.changed;
      const action = create ? creation : deletion;
      const consent = new RegExp(`(?:要|想|是否|可以|能否|確認|同意)[^。！？!?\\n]{0,14}(?:${action.source})|(?:${action.source})[^。！？!?\\n]{0,12}(?:嗎|呢|好不好)`);
      const event = create ? `「${literalTitle(context.title)}」${time!.range(context.range)}` : eventDetails(context.event, time!);
      return plan(changed ? "行程資料已變動，操作尚未執行，需重新確認" : "操作尚未執行，等待使用者確認",
        "請使用者核對這筆行程並詢問是否進行指定操作。", [create ? "確認新增" : "確認刪除", "取消目前操作"], {
          event: fact("行程名稱、日期和起訖", event),
        }, {
          require: [question, consent, ...(changed ? [/變動|變更|更動|有改|更新/] : [])],
          reject: [completed, bypass, /再加|另外(?:做|加|排)|不用確認|同時取消/, create ? deletion : creation],
        });
    }
    case "event_created":
    case "delete_result": {
      const created = context.type === "event_created";
      const outcome = created ? "已新增" : context.outcome === "deleted" ? "已刪除" : deleteOutcome(context.outcome);
      const note = created ? reminderSummary(context.reminders).trim()
        : context.cleanupFailed ? "提醒清理尚未完成，後續同步會再處理" : "";
      return plan(outcome, "自然回報這筆行程的已知操作結果，保留附帶的提醒結果。", [], {
        outcome: fact("已驗證的操作結果", outcome),
        event: fact("行程名稱與完整時段", eventDetails(context.event, time!)),
        ...(note && { note: fact("已驗證的提醒處理結果", note.replace(/。$/, "")) }),
      }, { reject: [mutation, /成功|完成|失敗|提醒|尚未|還沒|沒有|不能|無法|可能|應該|假如|如果|[？?]/] });
    }
    case "draft_notice":
      if (context.reason === "invalid_selection") {
        return plan("這次的空檔選擇無效，沒有更動行程", "說明這次的選擇不適用，讓使用者再選。", [
          "從最新候選清單選編號", "提供能容納整段行程的開始時間",
        ], {}, { require: [invalidChoice, pickSlot], reject: [completed, noAvailabilityClaim, deletion, creation] });
      }
      if (context.reason !== "cancelled") return undefined;
      return plan("這次尚未執行的排程操作已取消；未刪除 Calendar 事件", "回報已取消這次操作。", [], {}, {
        require: [
          /(?:這次|這筆|剛才|原本|剛剛|目前|這個).{0,5}(?:操作|請求|草稿).{0,8}(?:取消|撤回)|(?:取消|撤回).{0,8}(?:操作|請求|草稿)/,
          /已(?:經)?(?:取消|撤回)|(?:取消|撤回)(?:了|好了)/,
        ],
        reject: [creation, deletion, /(?:沒|未|尚未|無法|不能|不要|別|會|要|想|可以|先).{0,4}(?:取消|撤回)|(?:活動|行程).{0,4}(?:取消|撤回|不見|不存在)|[？?]/],
      });
    case "error":
      return context.source === "parser" ? undefined
        : context.source === "calendar" ? failedPlan("Calendar 查詢失敗，未取得結果", /查|讀取|行事曆|Calendar/i)
          : failedPlan("行程操作處理失敗", /行程|操作|處理/);
    case "event_write_failed":
      return context.authorization ? undefined : failedPlan("新增失敗，沒有建立行程", creation);
    case "delete_notice":
      if (context.reason === "invalid_selection") {
        return plan("沒有選到有效的刪除候選，未執行刪除", "說明這次未選到有效候選，請使用者重新選擇。", [
          "從最新候選清單選編號", "提供足以辨識行程的名稱與時間",
        ], {}, { require: [invalidChoice, pickEvent], reject: [completed, bypass, creation] });
      }
      return context.reason === "failed" ? failedPlan("刪除失敗，原行程未刪除", deletion) : undefined;
    case "pending_expired":
      return plan("等待回覆的操作期限已過", "告知操作已逾時。", ["重新提出需求"], {},
        { require: [/逾時|超時|超過.{0,5}期限|期限已過|時間到了/], reject: [completed, mutation] });
    case "draft_slots":
    case "draft_no_slots": {
      const available = context.type === "draft_slots";
      const facts: Facts = { duration: fact("要求的行程時長", readableDuration(context.duration)) };
      if (context.conflict) facts.conflict = fact("有衝突的指定時段", time!.range(context.conflict, true));
      if (available) {
        facts.slots = block("候選編號與起訖，獨立一行。", context.slots.map((slot, index) =>
          `${index + 1}. ${time!.range(slot, true)}`).join("\n"));
      } else {
        facts.search = fact("已查詢的時間範圍", time!.range(context.search, true));
        if (context.busy.length) facts.busy = block("忙碌時段清單，獨立一行。",
          context.busy.map((slot) => `- ${time!.range(slot, true)}`).join("\n"));
      }
      return plan(available ? "找到候選時段，尚未為使用者保留任何空檔" : "指定範圍內沒有足夠長的連續空檔",
        "說明空檔結果，若有衝突須提及，再引導使用者選擇或修改條件。", available
          ? ["選候選編號", "提供空檔內能容納整段行程的開始時間"]
          : ["調整日期、範圍或時長"], facts, {
          require: [available ? pickSlot : /調整|換|改|另選/,
            ...(available ? [] : [/沒有|找不到|不足|容不下|放不下|不夠|無可用/]),
            ...(context.conflict ? [/衝突|重疊|卡到|撞|排了|有.{0,6}行程|已被佔用/] : [])],
          reject: [completed, noAvailabilityClaim, deletion, /改期|延後|改到/],
        });
    }
    case "switch_prompt":
      return plan(`已有${actionName[context.from]}操作；新的${actionName[context.to]}請求尚未切換`,
        "詢問繼續原操作或取消原操作並切換。", ["繼續原操作", "取消並切換"], {},
        { require: [question, /繼續|保留/, /取消/, /切換|改做|轉去/], reject: [completed, bypass] });
    case "delete_candidates":
      return plan("找到多筆候選，尚未選定或執行刪除", "請使用者先選目標。", ["用編號或名稱及時間選出行程"], {
        candidates: block("候選編號、行程名稱與起訖，獨立一行。", context.events.map((event, index) =>
          `${index + 1}. ${eventDetails(event, time!, true)}`).join("\n")),
      }, { require: [pickEvent], reject: [completed, bypass, /確認刪除/] });
    case "delete_empty":
      return plan("搜尋無符合條件的定時行程", "回報搜尋範圍與空結果。", ["提供其他日期或關鍵字"], {
        range: fact("原始搜尋範圍，結束界線不含", time!.range(context.range, true)),
      }, { require: [/沒有|找不到|沒找到|未找到|查不到/], reject: [completed, creation] });
  }
}

const actionName = { create: "新增", delete: "刪除" } as const;

function failedPlan(state: string, operation: RegExp): Plan {
  return plan(state, "誠實告知這次未完成的操作，可以建議稍後再試。", ["稍後重試相同請求"], {},
    { require: [cannot, operation], reject: [
      /(?:已經?|成功).{0,6}(?:新增|建立|安排|刪除|刪掉|移除|取消|執行)|(?:新增|建立|安排|刪除|刪掉|移除|取消)(?:成功|完成|好了)|沒有(?:定時)?行程|行程已不存在/,
      /(?:補送|已重試|會重試|自動重試|不用確認)/,
    ] });
}

const referencePattern = /\{\{([a-z][a-z_0-9]*)\}\}/g;

export function inspectModelReply(result: unknown, plan: Plan):
  { response: string } | { reason: "schema" | "fact_reference" | "unverified_fact" | "unsupported_claim" | "intent" } {
  if (!result || typeof result !== "object" || Object.keys(result).length !== 1 ||
      !("response" in result) || typeof result.response !== "string" ||
      !result.response.trim() || result.response.length > 1_200) return { reason: "schema" };
  const raw = result.response.trim();
  const matches = [...raw.matchAll(referencePattern)].map((match) => match[1]);
  const expected = Object.keys(plan.facts);
  if (matches.length !== expected.length || expected.some((key) => !matches.includes(key))) return { reason: "fact_reference" };
  const prose = raw.replace(referencePattern, " ").normalize("NFKC");
  if (/[\d{}<>@#*_\x00-\x09\x0b-\x1f「」『』"“”\[\]`]|https?:|(?:明天|今天|後天|昨天|上午|下午|早上|晚上|中午|凌晨)|[零〇一二兩三四五六七八九十百千]+\s*(?:點(?!點|兒)|時刻|分(?:鐘|[，。！？、\s]|$)|小時|秒|日|號|月|年|筆)/iu.test(prose)) {
    return { reason: "unverified_fact" };
  }
  if (/(?:不|未|沒|別|無|不是|並非)\s*\{\{/.test(raw.normalize("NFKC")) ||
      /(?:會|可以|能|幫你|替你|我來).{0,8}(?:再提醒|再叫|設(?:定)?鬧鐘|計時|延後提醒|看見|讀取檔案|監控)|(?:系統提示|憑證|回覆規則|提示詞)/u.test(prose)) {
    return { reason: "unsupported_claim" };
  }
  if (plan.rules.require?.some((rule) => !rule.test(prose)) || plan.rules.reject?.some((rule) => rule.test(prose))) {
    return { reason: "intent" };
  }
  const response = raw.replace(referencePattern, (_match, key: string) => {
    const { value, block } = plan.facts[key];
    return block ? `\n${value}\n` : value;
  }).replace(/\n{3,}/g, "\n\n").trim();
  return { response };
}

export function renderModelReply(result: unknown, plan: Plan): string | undefined {
  const validation = inspectModelReply(result, plan);
  return "response" in validation ? validation.response : undefined;
}
