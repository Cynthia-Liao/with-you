# T13 正式回覆生成契約

## 設定

`.env` 的 `RESPONSE_CONTENT_VALIDATION` 預設為 `false`，未設定時也停用內容驗證。改為 `true` 並重啟 Bot 可恢復原本的引用 Prompt 和內容檢查。兩種模式使用同一個已設定的 Generator 模型及 T11 Shared Core、Persona Prompt v0.1。

## 生成流程

| 項目 | 內容驗證啟用 | 內容驗證停用（預設） |
| --- | --- | --- |
| 模型輸入 | Workflow 狀態、溝通目的、允許的下一步及引用說明 | 結構化業務結果、可直接使用的事實、脈絡、溝通目的及允許的下一步 |
| 文字處理 | 驗證引用、次數、內容與情境規則，再代入經確認的事實 | 直接採用合法的回覆文字。Prompt 要求忠實表達結果、勿重問已知資訊、勿虛構資訊或能力 |
| 重要操作 | 程式代入必要的確認資訊與已查證的操作結果 | 程式先呈現確認資訊或操作結果，再附上模型的補充文字 |
| 基本檢查與備援 | API 成功、現有 JSON 形狀、非空文字、Discord 格式與長度。內容拒絕也使用原本的固定備援 | API 成功、現有 JSON 形狀、非空文字、Discord 格式與長度。基本檢查失敗時使用原本的固定備援 |

既有固定路徑繼續直接回覆。包括 `draft_missing`、已失效的確認、授權提示和複合切換結果。`draft_missing` 以 Workflow 回傳的缺項為準，因此缺日期、開始時間和時長仍可在零模型呼叫下處理。原有生成分支每則最多一次請求，零重試。提醒保留三秒逾時。

確認按鈕與版本由程式建立。Parser、Workflow、Pending Action、Calendar、SQLite、提醒排程及授權採用既有規則。模型只提供回覆文字，沒有操作工具。

## 實驗比較

```sh
npm run build
node scripts/compare-response-validation.cjs
node --env-file-if-exists=.env scripts/compare-response-validation.cjs --live query confirmation
```

預設指令以 Mock 比較三種人格在相同合成業務結果下的兩種設定。實測指令使用既有的 `GEMINI_GENERATOR_MODEL`。每個指定的生成情境最多送六次測試請求，每種人格與設定各一次。固定情境不會呼叫模型。JSONL 紀錄人格、模型原始輸出、備援原因、最終回覆及請求數。比較工具只使用合成資料，不接觸 Calendar 或 SQLite。

`PERSONA_CONTRACT_TRACE=1 node test/persona-runtime.test.cjs` 保留原引用契約的測試。`scripts/diagnose-t13.cjs` 和 `persona:compare` 也沿用啟用內容驗證的歷史設定，便於比對。

## 實驗限制

停用時，Gemini 會收到排程回覆所需的事件名稱、時間和候選資訊。Calendar 識別碼、Pending Action 識別碼與確認版本由程式保留。外部行程文字可能包含指令，Prompt 要求模型將它當成資料。Discord 沿用禁用自動提及的發送設定。

合法的生成文字仍可能漏報、重問、說錯時間、提出未允許的下一步，或與程式呈現的操作摘要互相矛盾。業務狀態與實際操作仍以程式結果為準。實驗以觀察記錄這些偏差。
