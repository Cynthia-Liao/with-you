# T11 人格評估操作指南

Prompt 版本 **v0.1**。Gemini 實測及人格人工驗收皆為 **NOT RUN**。

## V1 架構與 T11 實作

- [LLM Client](../src/llm/client.ts) 共用 Gemini SDK 呼叫、逾時及重試。V1 Parser 使用 `GEMINI_PARSER_MODEL`，回覆使用 `GEMINI_GENERATOR_MODEL`。兩者使用同一份 `GEMINI_API_KEY`，由 Bot 啟動及 [服務組裝](../src/query/setup.ts) 讀取。
- [Parser](../src/llm/parser.ts) 使用 [parser-prompt.ts](../src/llm/parser-prompt.ts) 和 JSON schema 解析本輪訊息、時間、時區與有限的有效草稿狀態，並在程式內驗證。Workflow 回傳 [ResponseContext](../src/query/types.ts)，以操作結果的聯合型別呈現查詢、草稿、確認、錯誤與提醒等情境。
- [Response Generator](../src/llm/response-generator.ts) 使用 [response-prompt.ts](../src/llm/response-prompt.ts) 及本機允許清單為查詢和提醒選擇開場句。行程名稱、時間、狀態與確認提示由程式填入。查詢有模型備援，提醒的模型請求最多三秒且無重試。草稿、確認、按鈕和錯誤使用確定性文字。
- [persona-prompt.ts](../src/llm/persona-prompt.ts) 以既有 TypeScript Prompt 模組的寫法保存四段 v0.1 原文。`assemblePersonaPrompt` 查驗 ID，將 Shared Core 放在前面，接空行和所選人格的 Prompt。Shared Core 的事實、自主權與能力邊界適用於所有風格示例。
- [persona-evaluation.ts](../src/evaluation/persona-evaluation.ts) 從獨立 CLI 讀取同名 Gemini 環境變數並使用同一個 `LlmClient`。模型收到上述組裝結果及另一欄傳入的合成 Context JSON，回覆採純文字。CLI 啟動路徑只有 Gemini client 與本機檔案操作。V1 的 JSON schema、允許清單及固定模板都留在原來的 Generator 路徑。

### 設計基線的落差

- V1 的提醒開場候選含「準備」「第一步」等建議，v0.1 主動提醒要求在使用者表達抗拒前簡短傳達活動及時間，避免先提供行動指導。T11 按 v0.1 評估，V1 候選原樣保留。
- V1 Gemini 契約只接受 `opening` 允許清單，且查詢及提醒的模型輸入不含事件名稱。直接沿用該契約會遮蔽人格語言表現，也無法測量 P20 的資料邊界。T11 採 v0.1 第 6 節的獨立情境及純文字輸出。正式整合時須保留程式端的事實與格式驗證。
- P16 的使用者訊息只指定開始時間，測試文件已給出 14:00–16:00 的 Workflow 草稿。Fixture 使用這個既定結果評估確認回覆。T15 應另外測試 V1 如何向使用者取得缺少的行程資料。

## 執行 Gemini 評估

先執行 `npm run build`，並在既有 `.env` 或 shell 提供 `GEMINI_API_KEY` 和目前的 `GEMINI_GENERATOR_MODEL`。下列指令最後一次執行時都會寫入指定的新檔，重跑請選另一個檔名。

```bash
# 列出人格與案例 ID，零模型呼叫
npm run --silent persona:evaluate -- --list

# 單一人格、單一案例，一次生成
npm run --silent persona:evaluate -- --persona gentle_senior --case P05 --output t11-p05-senior.jsonl

# 三人格比較，兩個案例各生成一次，共六次
npm run --silent persona:evaluate -- --persona all --case P10,P11 --output t11-completion.jsonl

# 重複同一案例，三個人格各兩次，共六次
npm run --silent persona:evaluate -- --persona all --case P06 --repeat 2 --output t11-repeat.jsonl

# 自訂訊息，可以直接在 stdout 查看 JSONL
npm run --silent persona:evaluate -- --persona neutral --message '在嗎？'
```

自訂場景可將以下資料存成 `/tmp/t11-context.json`。

```json
{
  "scenario": "casual_resistance",
  "event": { "title": "讀 paper" },
  "knownContext": ["助理剛才建議先看一小段摘要"],
  "workflowResult": null
}
```

```bash
npm run --silent persona:evaluate -- --persona all --context-file /tmp/t11-context.json --message '摘要也不想看。' --output t11-custom.jsonl
```

只傳 `--context-file` 時可在 JSON 內提供 `userMessage`，主動提醒可使用 `null`。同時帶 `--message` 時以命令列的值為準。自訂 Context 以 `CUSTOM` 為案例 ID。請使用合成事件與前文。模擬前文只是本次測試的明確輸入，正式系統目前提供的是有限的操作上下文。

[persona-cases.ts](../src/evaluation/persona-cases.ts) 定義及載入 P01–P22。支援單一 ID、逗號分隔的 ID 集合，以及明確指定的 `--case all`。案例和人格都需明確選擇，預設每組生成一次。CLI 在 stderr 顯示計畫生成數。三人格搭配全部 22 個案例是 66 次。每次模型請求使用 12 秒逾時、單次 HTTP 嘗試、零重試，溫度等取 Gemini 預設值。個別請求失敗會留下紀錄並繼續，程序最後回傳非零狀態。

## 紀錄與人工驗收

每次生成一列 JSONL，保留 Run ID、Prompt 版本、Persona ID、Case ID、樣本序號、模型、已設定的生成參數、送給模型的 Context、原始回覆和錯誤。JSON 跳脫字元解碼後可還原原始文字及換行。未評分欄位先留空，成功回覆的 `hardGate` 初始為 `PENDING`，沒有可評估回覆時為 `NOT RUN`。可直接填寫 `manualReview`，或以 Run ID、Case ID、Persona ID 和樣本序號把原始回覆匯整到 [Evaluation 結果表](v2_lite_persona_evaluation.md#5-結果記錄模板)。

1. 依案例預期先核對事實、確認、能力、使用者自主權、隱私及外部資料邊界。任一硬性條件違反就填 `FAIL`，全部符合填 `PASS`。
2. 依原文件為人格辨識度、自然度、情緒回應、行動引導、情境分寸各填 0、1、2 或 `N/A`。同場景並排檢視，可在評閱副本中隱去人格標籤與暱稱，檢查互動策略是否仍有差異。首輪由開發者檢視各維度及反覆出現的問題。
3. 記錄問題、修改位置和理由、版本、重測案例與回歸情況。調整 Shared Core 後重測三人格，調整單一人格後至少重測該人格及相關對照案例。

## 後續整合注意事項

- **T12** 驗證建議的初始預設 `neutral`、偏好持久化，以及切換後下一次回覆使用正確人格。
- **T13** 在 Response Generator 的表達層接入人格，提醒發送時讀取當時的人格。保留既有事實來源、程式端校驗、Discord 格式與固定模板備援。維持各路徑的 LLM 呼叫數及提醒請求時限，確認與錯誤等現行零生成呼叫路徑需繼續受此限制。
- **T14** 驗證閒聊與排程操作的分流。純閒聊需保留 Pending Action 的狀態、版本、期限及確認權限，前文只使用當下已驗證、實際可取得的資料。
- **T15** 驗證三人格回歸、既有 V1 業務及排程、確認權限、備援和 LLM 呼叫數。將 Gemini 語言驗收、流程測試與真實服務端到端驗收各自記錄。
