# V1 實作報告

V1 以單一授權 Discord 使用者、單一 Google Calendar、單一 Bot 程序為運作單位。Calendar 是事件權威來源。SQLite 保存操作與提醒狀態，Scheduler 用程序內的計時器觸發提醒。

## 功能完成清單

| 階段 | 已實作能力 |
|---|---|
| T01–T03 | Discord 連線、授權與原頻道回覆。Google Calendar OAuth、唯讀 CLI、分頁及時區正規化。Gemini 結構化解析與固定模板備援 |
| T04–T05 | SQLite 草稿、五分鐘期限、單一 Active Action、時間歧義釐清、FreeBusy 衝突檢查與空檔選擇 |
| T06 | 自然語言與按鈕共用確認、原子執行權、Calendar 新增、來源標記與原 ID 查證 |
| T07–T08 | 開始前 10 分鐘及開始當下提醒、持久化與去重、啟動／每日同步、外部改期與刪除校正、部分失敗 |
| T09 | 搜尋、選擇、ETag 條件式刪除、取消相關提醒、原草稿與新請求的安全切換 |
| T10 | 整合與回歸檢查、確認送達保護、Discord 發送及關閉行為、安全相依套件更新、繁中格式統一與最終驗收文件 |

## 目錄及模組依賴

| 路徑 | 責任與主要依賴 |
|---|---|
| `src/index.ts` | 組裝 SQLite、Pending Action 與 Bot，連接 Discord 就緒事件和關閉生命週期 |
| `src/discord/` | Discord.js 訊息及按鈕授權、輸入轉換、按鈕識別與輸出。依賴應用層的 Handler 契約 |
| `src/query/` | `setup.ts` 組裝服務。Message Handler 協調，Conversation Manager 讀取有效上下文，Workflow Manager 分派查詢、新增、確認、刪除及切換。依賴 Calendar、Pending、Reminder 與 LLM 契約 |
| `src/calendar/` | OAuth、CLI、Google Calendar API adapter、Calendar Service、時間與可用區間運算。依賴 googleapis 與 Temporal |
| `src/llm/` | Parser、Response Generator、Gemini client。輸入經 schema 和本機驗證，結果文字由系統填入實際資料 |
| `src/pending/` | 操作型別、版本與狀態轉換、逾時掃描。依賴 Pending Action Repository |
| `src/reminder/` | 記憶體 Scheduler、提醒資格與發送、單事件及範圍同步。依賴 Calendar 查證、Reminder Repository、Response Generator 與 Discord Notifier |
| `src/storage/` | `node:sqlite`、資料表及 Repository。同步交易、版本比對與提醒狀態更新 |
| `test/`、`docs/` | Node.js 自動測試、設計基線、實作及驗收報告 |

## 三條執行期資料流

```mermaid
flowchart LR
  M[Discord 文字] --> A[授權與 Message Handler]
  A --> P[上下文與 Parser]
  P --> W[Workflow Manager]
  B[Discord 按鈕] --> I[授權與 Interaction Handler]
  I --> W
  W --> C[Calendar Service]
  W --> D[(SQLite)]
  W --> S[Reminder Sync]
  S --> J[Scheduler]
  J --> R[Reminder Service]
  R --> C
  R --> D
  W --> G[Response Generator]
  R --> G
  G --> N[Discord 回覆或通知]
```

- **文字**。Discord 先檢查授權、Bot 作者及文字頻道。Parser 接收本輪文字、訊息時間、時區，以及有效且同頻道的 `actionType`、`status`、可選的 `switchTo`。Workflow 管理 Calendar 和草稿，Response Generator 渲染結果。唯讀查詢和定時提醒的開場由 Gemini 在固定選項中擇一。事件名稱、時間和執行結果直接由程式填入。
- **按鈕**。Discord 解碼 command、action ID、版本及類型，Workflow 驗證後執行，經固定模板回應。此入口不讀取文字上下文或呼叫 Parser。確認及切換摘要送達後，才允許對應版本的文字確認。程序重啟後，缺少本次送達資訊的有效摘要會先重新顯示。
- **定時提醒**。Scheduler 觸發 Reminder Service，原子取得 `SENDING`，查證事件、開始時間及來源頻道，透過 Response Generator 及 Discord 發送，最後由 Repository 記錄實際結果。每日同步只使用 Calendar、SQLite 和 Scheduler。

## 資料模型與 SQLite

`pending_actions` 與 `reminders` 均為 STRICT 表。資料庫初始化位置由 `SQLITE_DATABASE_PATH` 決定，預設 `.data/with-you.sqlite`。

| 表 | 欄位與約束 |
|---|---|
| `pending_actions` | `id` 為 UUID 主鍵。存 `user_id`、`channel_id`、`action_type`、`status`、整數 `version`、`created_at`、`updated_at`、可空的 `expires_at`／`finished_at`、`payload` JSON、可空的 `execution_result` JSON。等待狀態需有期限，Active 狀態的 `finished_at` 必須為空。部分唯一索引限制每位使用者最多一筆 Active，另有等待期限索引 |
| `reminders` | `id` 為 UUID 主鍵。存 `calendar_id`、`event_id`、`event_start_time`、`reminder_type`、`scheduled_at`、`sent_at`、`status`、`error_code`。唯一鍵為日曆、事件、UTC 正規化開始時間及類型。只有 `SENT` 可有 `sent_at`。另有依日曆與事件的待發索引 |

- `CreateEventPayload` 保存名稱、日期、起訖、時長、偏好區間、空檔候選及尚需釐清的時間資訊。
- `DeleteEventPayload` 保存關鍵字、搜尋範圍及候選快照。目標摘要含 Calendar ID、Event ID、名稱、時間及 ETag。Google Calendar 的事件資料不另外建立本機總表。
- `pendingSwitch` 在同一筆 `payload` JSON 保存候選新草稿及提出時間。Repository 讀回時映射成共用欄位。
- `executionResult` 保存事件識別、寫入或查證階段和安全的錯誤代碼，以及提醒結果。刪除先保存已知 Calendar 結果，再處理提醒。
- `ReminderJob` 只存在記憶體。提醒狀態為 `PENDING`、`SENDING`、`SENT`、`FAILED`、`CANCELLED`。

### Pending Action 狀態轉換

| 從 | 到 | 條件 |
|---|---|---|
| 建立 | `COLLECTING` | SQLite 取得使用者的唯一 Active 名額 |
| `COLLECTING` | `AWAITING_SELECTION`／`AWAITING_CONFIRMATION` | 取得候選，或形成可確認的摘要 |
| `AWAITING_SELECTION` | `COLLECTING`／`AWAITING_CONFIRMATION` | 修改條件或選定項目 |
| `AWAITING_CONFIRMATION` | `COLLECTING`／`AWAITING_CONFIRMATION` | 草稿修改、衝突或事件版本更新 |
| 任一等待狀態 | `CANCELLED`／`EXPIRED` | 明確取消或達到五分鐘期限 |
| `AWAITING_CONFIRMATION` | `EXECUTING` | 最新有效確認取得 SQLite 執行權 |
| `EXECUTING` | `COMPLETED`／`PARTIALLY_COMPLETED`／`FAILED` | 根據 Calendar 及提醒結果保存終止狀態 |
| `EXECUTING` 刪除 | `AWAITING_CONFIRMATION`／`COLLECTING` | 查證發現事件變更或已不符合刪除資格 |
| `EXECUTING` | 保持原狀 | 寫入結果仍無法判定，等待啟動查證 |

提出切換會增加版本及暫存新請求。選擇繼續會清除暫存並保留原草稿。選擇切換在同一交易取消原草稿及建立新草稿。唯讀查詢不推進版本或期限。有效草稿補充、候選變動與階段變更會重設等待期限。

## 主要介面

| 介面 | 契約 |
|---|---|
| `HandleMessage(message, notify)` | 接收經 Discord 授權的文字及來源，解析並回覆文字與可選控制項 |
| `HandleInteraction(command, notify)` | 接收 action ID、版本、動作、使用者與來源頻道，跳過 Parser |
| `LlmParser.parse(ParserInput)` | 產生執行期驗證後的查詢、草稿、確認、取消、選擇或切換意圖。時間欄位以原文擷取後由程式正規化 |
| `WorkflowManager.handleParsed / handleButton` | 操作路由及規則，回傳 `ResponseContext` |
| `CalendarService` | 分頁查詢、單事件讀取、FreeBusy、可用時段、新增、刪除搜尋及 ETag 條件式刪除 |
| `PendingActionWorkflow` | 等待狀態、版本、五分鐘期限、切換交易、執行權與終止結果 |
| `ReminderSync.syncEvent / removeEventJobs / syncRange` | 單事件同步或清理、啟動及每日校正。範圍同步合併相同工作，全部分頁成功後才按 Calendar 結果校正 |
| `ResponseGenerator.generate(context)` | 以真實資料及固定模板產生繁中內容。查詢與提醒可選擇核准的開場句 |

## 排程、查證與失敗處理

- Bot 新增事件帶有 `createdBy=discord-scheduler`、`eventType=event`、`channelId`。未到期且符合條件的提醒在建立事件後立即記錄並註冊。啟動及每日按本地時間同步，預設 04:00 起查未來七日。若啟動同步遇到暫時性錯誤，可在 30 秒後重試一次。
- 提醒按已正規化的事件開始時間去重。發送前重新查證 Calendar，排除已刪除、改期或不符合資格的事件。離線期間已過期的提醒不補發。計時器已有工作的容許延遲為 60 秒。
- Calendar 新增以由操作 UUID 推導的固定 Google Event ID 查證。刪除以已選定的 Calendar ID、Event ID、ETag 查證。結果不明時只讀取原 ID，無法判定時保留 `EXECUTING`。外部變更會使舊摘要失效，刪除須重新取得確認。
- Calendar 確定成功但提醒處理部分失敗時，保存實際 Calendar 結果。暫時的提醒註冊或清理錯誤有限重試，後續再由啟動或每日同步校正。Discord 通知只有回應成功才保存 `SENT`。5xx／傳輸失敗不自動補送。Discord 的已知限速仍由 SDK 管理。
- 關閉時先停止接收新操作及新逾時掃描，等待當前工作和啟動恢復，再關閉 Scheduler、斷開 Discord 並釋放 SQLite。程序遭強制終止時，SQLite 已提交的狀態作為下一次恢復依據。

## 初稿與最終實作差異

| 實作指南初稿 | 最終實作 |
|---|---|
| 儲存層與提醒記錄時機待定 | Node.js 內建 SQLite，提醒註冊時先保存 `PENDING` |
| 可用 `SWITCHING` 表示切換等待 | 沿用原狀態，使用 `pendingSwitch` 保存上下文，交易保證單一草稿 |
| 文字流通常兩次 LLM | 有資料的查詢或空結果使用 Parser 加一次開場選擇。草稿、確認與錯誤用固定模板。按鈕和每日同步無 Gemini 呼叫 |
| 日期區間與刪除預設待定 | 指定日期含首末日。未指定時搜尋今天及未來七個完整日期。新增只支援單日本地時間，刪除可搜尋跨日區間 |
| 未定提醒重試與結果不明政策 | 限量重試可安全重試的註冊、清理或啟動同步。Calendar 不明寫入與 Discord 不明送達避免重送 |
| 最終回覆允許系統決定按鈕 | 按鈕照原契約驗證 ID 和版本，一般文字回覆不顯示這些欄位，文字可直接用序號或明確確認 |

## 已知限制與 V2 Backlog

- 唯讀查詢支援完整日期或日期區間，較細的時段查詢會請使用者提供日期。新增限單日定時事件。刪除限單筆有明確起訖與可用 ETag 的非重複事件。既有事件編輯、全天及重複事件管理留待後續產品決策。
- FreeBusy 再查和 Calendar 新增之間仍可能受外部更新影響。外部大幅提前開始時間可能早於同步或原時間查證，造成漏發。只要寫入查證仍不明，該操作便占用 Active 名額。
- Discord 及 SQLite 之間無跨系統原子交易。程序在發送成功後、紀錄前中斷時，`SENDING` 保留且不盲目重送。這項政策可能少送一則通知。用戶應限制在私人伺服器及可信頻道，並隔離測試資料。
- V2 Backlog 為任務開始／完成與進度、延後提醒、提醒時間和來源頻道偏好、DM、語氣／Persona，以及提醒成效評估。均屬後續範圍。

[原始實作指南](discord_scheduler_v1_implementation_guide.md) · [測試報告](v1_test_report.md)
