# Discord AI 排程管家｜V1 開發總綱

> 整理日期：2026-12-13｜版本：0.3.0（Implementation Guide / Working Draft）  
> 用途：將需求、系統資料流、模組設計及截至目前的 Data Model 討論整合成一份可直接開始開發的文件。  
> 依據：12/02 的 `01_requirements_v1.md`、`02_system_data_flow_v1.md`、`03_module_design_v1.md`，以及後續對話決策。後續決策優先於舊版草案。原三份文件不修改。

> V1 最終實作及驗收另見 [V1 實作報告](v1_implementation_report.md) 與 [V1 測試報告](v1_test_report.md)。本文件保留原始設計與開發順序。

**閱讀方式**：第 1–5 節是目前的產品與架構基線；第 6–7 節是資料模型與尚未完成的介面草案；第 8 節整理待決事項；第 9–10 節是建議實作順序與第一個 Codex Task。標為「建議」或「TBD」的內容並非已確認的規格，不必全部定案才開始第一個 Task。

## 1. 我們到底要做什麼？

### 1.1 產品問題

使用者經常知道自己該做什麼，也可能已經把事情記在行事曆中，但仍然遲遲沒有開始行動。產品希望透過 Discord 中的 AI 管家降低開始行動的阻力，讓系統不只是被動的排程演算法，而能在低風險的情況下主動協助，並在適當時間給予溫和提醒。

**Calendar 是管理時間的手段，Task 才是最終希望介入的對象。** V1 中暫時以有明確起訖時間的 Calendar Event 表示預定活動；不提前實作完整任務生命週期。Calendar 管理和主動 Reminder 都是核心功能，缺少任一項都不能視為完整 V1。

V1 驗證技術可行性，不宣稱已證實減少拖延；V2 才進一步評估提醒風格與行為引導的效果。

### 1.2 版本範圍

| 版本 | 目標 | 功能 |
|---|---|---|
| V1 | Calendar + Reminder 的最小可行技術版本 | 單一授權使用者、自然語言查詢／新增／刪除、空檔搜尋、多輪操作、確認按鈕、原頻道主動提醒、持久化與重啟恢復 |
| V2 | Task & Companion | 開始／完成回報、進度、延後提醒（例如再休息五分鐘）、年上溫柔／年下撒嬌／竹馬傲嬌三種 Persona；提醒時間、頻道、DM、預設偏好等客製化列入 backlog |
| Future | Nice to have | 每日早報、每日晚報與進一步任務規劃 |

V1 不做：全天事件管理、任務進度管理、提醒設定 UI、多人 OAuth、Event Bus、跨平台通知、完整操作歷程、修改既有 Calendar Event 的獨立操作。跨日與重複事件的細節尚未定案，不擴充為完整行事曆產品。

V2 若做比較實驗，建議固定提醒時間及功能，只改變語氣，可加入中性對照；評估開始延遲、完成情形、感受與壓力。這是未來研究方向，不是 V1 驗收條件。

### 1.3 開發原則

- 從零重新建立專案，不直接承接舊程式的理解債。
- 先了解模組、資料與契約，再讓 Codex 實作有明確邊界的小任務。
- 依系統提供的業務能力劃分責任，而不是依呼叫哪個 API 分類。
- LLM 理解與表達；確定性程式負責權限、狀態、計算與寫入。
- 低風險唯讀操作可以主動做；歧義及寫入必須確認，不替使用者決定目標。
- Google Calendar 是事件的權威來源；本地資料不成為第二份 Calendar。
- 不為不確定的未來需求引入複雜抽象。每完成一個 Task，先 review、測試、理解，再進下一個。

## 2. V1 功能與行為規則

| 功能 | 已確認規則 |
|---|---|
| 身分 | 單一允許的 Discord user ID、單一已授權 Google Calendar；其他使用者不能存取；私人伺服器測試 |
| 查詢 | 按使用者日期範圍讀取，以開始時間排序；找不到就如實回報；缺日期先釐清；不主動推薦空檔，除非使用者要求 |
| 新增 | 支援精確時段，或日期／偏好範圍＋持續時間；缺資料再問；若衝突則找附近連續空檔，列出定義範圍內所有合適候選，沒有就顯示相關已占用時間請使用者重選 |
| 刪除 | 有日期按指定範圍搜尋；只有關鍵字、沒有日期，先搜尋今天至未來 7 天；0 筆告知搜尋範圍並請補資料，1 筆展示確認，多筆先選擇再確認；不自動擴大搜尋 |
| 寫入確認 | 每次新增／刪除都要確認最新草稿；變更後重新確認；寫入前再次驗證衝突或刪除目標；不接受過期、舊版或重複執行的確認 |
| 多輪對話 | 一次只有一個主要 Pending Action；可插入查詢，不覆蓋草稿；新寫入請求先詢問繼續原操作或取消並切換；取消未執行草稿不等於刪除 Calendar 事件 |
| 逾時 | 等待使用者有效回覆五分鐘後，結束該操作並通知；有效補充後再次等待時重設期限；已完成的 Calendar 不受影響 |
| 提醒 | 僅 Bot 建立並標記的事件，開始前 10 分鐘、開始當下各一次，發送到建立該事件時所在的 Discord 頻道；不提供客製化 |
| 全天事件 | V1 不做全天事件管理，不新增或提醒全天事件；既有忙碌全天事件仍須影響空檔計算，可由 Calendar 的 busy intervals 處理，不必因此建立完整全天事件模型 |

注意：查詢與衝突檢查不能只看 Bot 建立的事件。使用者手動建立的有時間事件也可能阻擋空檔。只有提醒功能依 Bot 來源標記篩選。全天事件的查詢／刪除不屬本版管理範圍。

### 2.1 新增事件的歧義範例

原草稿為 15:00–17:00（120 分鐘）。

| 使用者說法 | 系統行為 |
|---|---|
| 改成四點開始 | 詢問維持兩小時（16:00–18:00）或維持五點結束（16:00–17:00） |
| 整個行程往後移一小時 | 意圖明確，可計算 16:00–18:00 |
| 改成四點到五點 | 更新草稿為 16:00–17:00 |
| 改成四點開始，一樣兩小時 | 更新草稿為 16:00–18:00 |

在釐清之前，不覆蓋成一組不一致的開始時間、結束時間和時長。上述更新一律只修改 Pending Action，最後仍需確認才能真正寫入。

## 3. 系統架構：八個頂層模組

| 模組 | 責任 | 內部元件／能力 |
|---|---|---|
| Discord Module | Discord 平台連線、授權檢查、輸入與輸出 | Discord Client、Message Listener、Interaction Listener、Notification Service |
| Message Handler | 協調使用者觸發流程的呼叫順序 | 文字入口、按鈕入口 |
| Conversation Manager | 在解析前準備上下文；唯讀目前 Pending Action | 最新訊息、目前時間／時區、必要草稿 |
| Workflow Manager | 解析後的業務決策與狀態管理；驗證確認、呼叫 Calendar、產生 Response Context | 查詢／新增／刪除、切換／取消／逾時、Reminder Sync direct call |
| LLM Module | 自然語言理解與表達 | Parser、Response Generator、共用 LLM Client |
| Calendar Module | 行事曆管理，封裝底層 Google API 與時間運算 | Calendar Service、Google Calendar Client、Availability / Time Utilities |
| Reminder Module | 主動提醒、排程與一致性校正 | Scheduler、Reminder Service、Reminder Sync |
| Storage Module | 業務資料讀寫、持久化 | Pending Action Repository、Reminder Repository、Database Client |

```mermaid
flowchart TB
    U[Discord 使用者] --> D[Discord Module]
    D --> H[Message Handler]
    H --> CM[Conversation Manager]
    H --> P[LLM Parser]
    H --> W[Workflow Manager]
    H --> G[Response Generator]
    H --> N[Notification Service]
    CM --> PR[(Pending Action Repository)]
    W --> PR
    W --> C[Calendar Service]
    W -->|Direct Call| SY[Reminder Sync]
    C --> GC[Google Calendar API]
    SY --> C
    SY --> Q[Scheduler]
    SY --> R[Reminder Service]
    Q --> R
    R --> C
    R --> RR[(Reminder Repository)]
    R --> G
    R --> N
    P --> LC[LLM Client]
    G --> LC
    LC --> L[Gemini API]
    N --> U
```

圖示為主要呼叫關係，不是精確執行順序。Notification Service 屬 Discord Module；Parser、Generator、Client 屬 LLM Module；Sync、Scheduler、Reminder Service 屬 Reminder Module；兩個 Repository 屬 Storage Module。子元件是邏輯責任，不要求一個方塊就開一個 class 或檔案。

### 3.1 幾個最容易混淆的責任

- Message Handler 決定「先呼叫誰、再呼叫誰」；Workflow Manager 決定「接下來該不該做某個操作」；Conversation Manager 只決定解析需要什麼上下文。
- Parser 提取意圖、參數與目前操作的關係，不直接呼叫 Calendar。Response Generator 根據已驗證的執行結果寫自然語言，不生成可用時段、改寫事件時間或決定操作按鈕。共用 LLM Client 封裝模型 API、逾時、重試、錯誤及用量紀錄。
- 空檔計算在 Calendar Module 內，即使它本身不需要呼叫 API，仍是 Calendar 管理能力。Workflow Manager 不需要知道它的實作細節。
- Scheduler 決定何時觸發；Reminder Service 決定是否發、發什麼；Reminder Sync 維護排程與 Calendar 的一致性。
- Repository 負責怎麼存，不決定何時存、如何轉換狀態或何時提醒。Discord Adapter 不決定業務流程；Notification Service 封裝 Discord 發送，不另外導入跨平台服務。

## 4. 三條 Runtime Flow

### 4.1 自然語言訊息（正常兩次 LLM）

```text
Discord Message Listener（授權）
  → Message Handler
  → Conversation Manager（讀目前 Pending Action）
  → LLM Parser（意圖與欄位）
  → Workflow Manager（驗證、狀態轉移、必要的 Calendar／Reminder 操作）
  → Response Generator（使用實際結果生成文字）
  → Notification Service（回覆本次互動的頻道）
```

Message Handler 接收各子元件回傳值並依序呼叫下一個；Parser 不直接呼叫 Workflow Manager，Generator 不直接發送 Discord 訊息。系統只需傳入最新訊息、必要結構化狀態、目前時間與時區，不預設傳送完整聊天紀錄。

### 4.2 按鈕互動（零次 Parser）

```text
Discord Interaction Listener（授權、轉成 Button Command）
  → Message Handler
  → Workflow Manager（驗證 action ID、owner、version、期限、status）
  → 必要的 Calendar／Reminder 操作
  → Response Generator（需要自然語言回覆時）
  → Notification Service／interaction 回應
```

按鈕是結構化指令，跳過 Conversation Manager 與 Parser；輸出若為自然語言仍可用 Generator。按鈕內容與可用操作由程式決定。確認自然語言和按鈕都不能繞過系統驗證。

### 4.3 時間觸發（零次 Parser）

```text
Scheduler → Reminder Service
  → Reminder Repository（查發送狀態）
  → Calendar Service（重新驗證事件）
  → Response Generator（生成提醒文字；失敗改固定模板）
  → Notification Service（事件指定頻道）
  → Reminder Repository（記錄實際發送結果）
```

每日校正及啟動同步不需要 LLM。Reminder 是獨立於對話的觸發流程，使用者不需要先發訊息。

## 5. Reminder 的行為與失敗處理

### 5.1 建立排程與恢復

- Bot 建立 Calendar Event 時寫入 Google Calendar private extended properties：`createdBy=discord-scheduler`、`eventType=event`（預留分類，不是 V1 任務狀態）、`channelId`（建立該事件時所在的頻道）。
- Calendar 新增／刪除成功後，由 Workflow Manager 直接呼叫 Reminder Sync；不透過 Event Bus。
- Reminder Sync 比對 Calendar 與發送紀錄，新增、取消或更新記憶體內的 Scheduler Jobs。
- 每日一次校正、Bot 啟動時校正、Bot 自身變更後立即更新；實際提醒前重新驗證事件存在、來源、開始時間及發送頻道。若事件已刪除或改時，舊提醒不應照常發送。
- 尚未到期的 Job 可由 Calendar＋Reminder Record 重建，不持久化 Job 本身。

### 5.2 Partial Failure：兩個功能都是核心

| 結果 | 行為 |
|---|---|
| Calendar 明確失敗 | 不建立提醒，不宣稱已成功 |
| Calendar 成功、提醒建立成功 | 完整成功 |
| Calendar 成功、提醒建立暫時性失敗 | 只重試提醒建立一次；不可重新新增 Calendar |
| Reminder 重試後仍失敗／不可重試 | 保留 Calendar，記錄並回報部分成功；每日／啟動同步嘗試補建尚未到期的提醒 |
| LLM 生成提醒失敗 | 使用固定模板，繼續發送 |
| Discord 發送失敗 | 保存失敗資訊，不標為 SENT；重試政策待決 |

不回滾 Calendar 的原因不是 Reminder 不重要，而是應保留成功結果並恢復失敗部分。Calendar API 逾時但實際結果不明，不等於明確失敗；不得盲目重送。刪除成功而提醒取消失敗，也應分開記錄，並由發送前驗證阻止已刪除事件的提醒。

已知限制：外部直接提前事件可能在下一次同步前漏發；重啟時 Calendar API 不可用會延遲恢復；Discord 已發送但本地紀錄尚未寫入時若當機，可能重複發送。V1 不承諾即時同步、exactly-once 或所有漏發皆能補救。

## 6. Data Model：目前討論到哪裡？

### 6.1 資料保存位置

| 資料 | 權威／儲存位置 | 重啟後 |
|---|---|---|
| Calendar Event | Google Calendar | 重新查詢 |
| Pending Action | 本地持久化 | 恢復有效操作；逾時標記結束；保留最終歷史 |
| Reminder Record | 本地持久化 | 查詢已發送及失敗紀錄 |
| Reminder Job | Memory | Calendar＋Reminder Record 重建 |
| LLM Input／Output | Memory（當次流程） | 不需恢復完整對話 |
| Config | 環境變數／設定檔 | 重新載入 |

SQLite 是目前建議而未正式定案的底層儲存技術。Pending Action 與 Reminder Record 是兩個主要持久化實體，不需要 Calendar Event 本地總表。日後建議統一命名 `PendingActionRepository`（舊文件亦稱 Pending Task Repository）。

### 6.2 Pending Action（已確認結構方向）

Pending Action 是尚未完成的 **Calendar 操作**，不是使用者的工作待辦。採用 TypeScript Discriminated Union：共用 Base、依 `actionType` 區分 Payload。增加不同操作時可新增對應型別，而非所有欄位都塞進同一張介面。

| Base 欄位 | 型別草案 | 用途 |
|---|---|---|
| `id` | string | 操作唯一 ID |
| `userId` | string | 所屬使用者 |
| `channelId` | string | 來源頻道 |
| `status` | PendingActionStatus | 目前階段或最終結果 |
| `version` | number | 草稿版本，防止舊確認 |
| `createdAt` | string | 建立時間 |
| `updatedAt` | string | 更新時間 |
| `expiresAt` | string or null | 等待回覆期限 |
| `finishedAt` | string or null | 結束時間 |
| `executionResult` | object or null | Calendar／Reminder 執行結果及錯誤資訊 |

`actionType`、`payload` 由各操作型別決定。欄位名稱與型別為目前草案，時間建議統一使用帶 offset 的 ISO 8601 或 UTC ISO 8601；不使用只有 HH:mm 的絕對事件時間。

| Status | 意義 |
|---|---|
| COLLECTING | 收集資訊／釐清歧義 |
| AWAITING_SELECTION | 等待選擇候選時段或事件 |
| AWAITING_CONFIRMATION | 已展示最新草稿，等待確認 |
| EXECUTING | 正在執行有效確認的操作 |
| COMPLETED | 完整成功 |
| PARTIALLY_COMPLETED | 部分成功（如 Calendar 已寫入，Reminder 未建成） |
| FAILED | 已知操作失敗 |
| CANCELLED | 使用者取消 |
| EXPIRED | 等待回覆逾時 |

前四者為進行中狀態，後五者為終止狀態。**已確認：保留每筆操作的最終 Payload、Status、Execution Result；更新原紀錄，不另外保留每次修改／每次對話的完整歷程。** 歷史資料不介入當前解析；查詢目前 Pending 時必須篩選進行中狀態。`EXECUTING` 遇到重啟必須先查核結果，不能直接重跑。

```mermaid
stateDiagram-v2
    [*] --> COLLECTING
    COLLECTING --> AWAITING_SELECTION: 候選項目
    COLLECTING --> AWAITING_CONFIRMATION: 資料完整且已檢查
    AWAITING_SELECTION --> COLLECTING: 補充或修改
    AWAITING_SELECTION --> AWAITING_CONFIRMATION: 選定並驗證
    AWAITING_CONFIRMATION --> COLLECTING: 修改或需釐清
    AWAITING_CONFIRMATION --> EXECUTING: 最新有效確認
    EXECUTING --> COMPLETED
    EXECUTING --> PARTIALLY_COMPLETED
    EXECUTING --> FAILED: 已知失敗
    COLLECTING --> CANCELLED
    COLLECTING --> EXPIRED
    AWAITING_SELECTION --> CANCELLED
    AWAITING_SELECTION --> EXPIRED
    AWAITING_CONFIRMATION --> CANCELLED
    AWAITING_CONFIRMATION --> EXPIRED
```

這張圖省略唯讀插入、新操作切換、重啟查核等分支。舊版資料流曾用 `Switching`，最新狀態清單未正式定義如何表示等待切換；可先用額外結構保存新請求／待選決策，是否獨立 `SWITCHING` 狀態仍待定。不可因圖中省略而忽略切換需求。

### 6.3 Create Event Payload（欄位草案）

| 欄位 | 意義 |
|---|---|
| `title` | 名稱，最終必要 |
| `startTime` | 確切開始時間，最終必要 |
| `endTime` | 確切結束時間，最終必要 |
| `durationMinutes` | 使用者要求的時長／輔助資訊 |
| `preferredTimeRange` | 期望時間範圍 |
| `candidateSlots` | 系統計算出的候選空檔 |
| `pendingClarification` | 暫存歧義修改，具體結構待定 |

初期允許欄位缺失；已確認草稿才轉成必填 `title`、`startTime`、`endTime` 的 Calendar Create Input，附來源 metadata。維護時間一致性：若三個時間欄位均存在，`endTime - startTime` 必須等於 `durationMinutes`；意圖不明則詢問。使用者僅提供日期等不完整線索時如何保存，以及 clarification 的精確型別，尚待介面設計。

### 6.4 Delete Event Payload（欄位草案）

| 欄位 | 意義 |
|---|---|
| `searchKeyword` | 搜尋關鍵字 |
| `searchTimeRange` | 搜尋區間，無日期用今天至未來 7 天 |
| `candidateEvents` | 搜尋出的候選 CalendarEvent（暫存快照） |
| `targetEventId` | 選定要刪除的 Event ID |

真正刪除前必須取得明確目標與確認。重新讀取目標，若使用者確認過的內容已變動，重新展示並確認，不直接刪除。確認快照可由候選資料中選定者或額外欄位保存，具體契約待定。

```ts
// 型別示意；非最終 schema
// PendingActionBase / CreateEventPayload / DeleteEventPayload 依上述欄位定義
// actionType 是 discriminator

type PendingAction = PendingActionBase & (
  | { actionType: "create"; payload: CreateEventPayload }
  | { actionType: "delete"; payload: DeleteEventPayload }
);
```

### 6.5 Calendar Event（限有時間事件）

| 欄位 | 型別草案 |
|---|---|
| `eventId`、`calendarId`、`title` | string |
| `startTime`、`endTime`、`updatedAt` | string |
| `createdBy`、`eventType`、`channelId` | string or null |

由 Calendar Service 將 Google Calendar 回傳資料轉成內部統一格式。`createdBy` 等欄位取自 private extended properties。這不是一張本地資料表。全天忙碌區間與其他 busy 資料可透過獨立 TimeRange 表示，不強迫塞入有時間的 CalendarEvent 型別。

### 6.6 Reminder Record（目前最後一個討論點，未定案）

| 欄位 | 用途 |
|---|---|
| `id` | 紀錄識別碼 |
| `eventId`、`calendarId` | 對應事件 |
| `eventStartTime` | 提醒所依據的開始時間版本 |
| `reminderType` | 提前 10 分鐘或開始當下 |
| `scheduledAt` | 預定發送時間 |
| `sentAt` | 實際成功發送時間（未成功時 null） |
| `status` | 提醒發送狀態 |
| `errorCode` | 錯誤資訊 |

兩種仍待使用者決定的儲存時機：

- A：註冊排程就寫 Reminder Record，保存尚未發送、成功、失敗等狀態；Job 仍然只在記憶體。
- B：嘗試發送時才寫 Reminder Record，只保存實際執行相關紀錄。

**開發建議（非已定案）：** A 比較方便觀察提醒是否成功建立與除錯；但如果採 A，存在 PENDING record 不等於記憶體中存在 Job，重啟仍要重新建立。B 較精簡。可先從其他模組開始，不必現在阻塞開工。

建議去重鍵：`calendarId + eventId + normalized eventStartTime + reminderType`。不同時間表示法應先正規化成同一個 instant；時間改動後舊 Job 取消，新提醒依新時間建立。是否採 `PENDING / SENDING / SENT / FAILED / CANCELLED` 等狀態、漏發狀態與是否記錄每次嘗試，均待正式定案。建立 Job 的部分失敗與實際 Discord 發送失敗是不同事件，不應混成同一個成功狀態。

### 6.7 尚未正式討論的資料模型（起步草案）

| Model | 建議最小內容 | 用途 |
|---|---|---|
| TimeRange / TimeSlot | start, end（完整 timestamp） | 占用區間、候選時段 |
| ReminderJob | 去重鍵、calendarId、eventId、eventStartTime、reminderType、scheduledAt | Scheduler 記憶體任務 |
| MessageInput | userId、channelId、messageId、text、receivedAt | Discord 轉成平台無關的輸入 |
| ButtonCommand | userId、channelId、actionId、version、command | 確認、取消、選擇或切換；選項識別欄位待定 |
| ParserInput | currentMessage、now、timezone、必要的 active Pending Action | 不預設附完整聊天歷史 |
| ParserOutput | intent、relationToPendingAction、extracted fields | 結構化語意，不是已授權操作 |
| ResponseContext | responseType、facts、允許的下一步／限制 | 由系統提供已驗證結果給 Generator |

例如 Parser 可辨識 `continue / new_request / cancel / unclear`，搭配 query、free-slot query、create、delete 等 intent；實際枚舉值及驗證 schema 尚未完成。Response Context 需區分詢問資料、候選、確認、完整成功、部分成功、錯誤與提醒。按鈕和發送目標由確定性程式提供，不由 LLM 決定。上述不是完整 Interface Contract。

## 7. Interface Contract 的開發起點（建議草案）

目前正式完成的是模組設計，Data Model 仍在進行。為了可以開始動手，以下先列出各模組候選公開能力，不要求一次實作；實際函式名、型別及錯誤契約在各 Task 前才確認。

| 模組 | 建議的公開操作 | 回傳／責任 |
|---|---|---|
| Message Handler | `handleMessage(input)`、`handleInteraction(command)` | 協調流程，不直接處理 SDK 物件 |
| Conversation Manager | `buildParserInput(input)` | ParserInput，讀 active pending |
| Parser | `parse(input)` | 通過結構驗證的 ParserOutput 或錯誤 |
| Workflow Manager | `handleParsed(...)`、`handleCommand(...)`、`expire(...)` | ResponseContext＋系統決定的按鈕／操作結果 |
| Response Generator | `generate(context)` | 自然語言文字；失敗固定模板 |
| Calendar Service | `listEvents(range)`、`getEvent(id)`、`findAvailableSlots(...)`、`checkConflict(...)`、`createEvent(input)`、`deleteEvent(id)` | 正規化事件、空檔或明確 API 結果；不包含對話狀態 |
| Reminder Sync | `syncAll()`、`syncEvent(...)`、`removeEventJobs(...)` | 重建／更新／取消提醒的結果 |
| Scheduler | `schedule(job)`、`cancel(key)` | 註冊或取消結果；同 key 不重複註冊 |
| Reminder Service | `plan(event)`、`execute(job)` | 計算提醒／執行提醒，保存發送結果 |
| Pending Action Repository | `findActive(userId)`、`get(id)`、`save(action)` | 讀寫資料；終止時更新狀態，不物理刪除歷史 |
| Reminder Repository | `findByKey(key)`、`save(record)` | 讀寫提醒紀錄；待選定 A/B 策略 |
| Notification Service | `sendToChannel(channelId, message)` | 實際發送結果；按鈕回應契約另定 |

Calendar 的 create/delete 方法只能由已完成確認的業務流程觸發；不要讓 Parser 或 Discord Listener 直接呼叫。Calendar 的明確失敗與結果不明須能區分。以上方法是設計方向，不是對特定 SDK 的保證，也不需要預先建造所有空殼。

## 8. 尚未定案的問題（在對應 Task 前才決定）

| 類別 | 待決事項 | 最晚需要決定時 |
|---|---|---|
| 專案技術 | SQLite 是否採用、套件選擇、OAuth/token 儲存、部署環境 | 對應 Adapter／Storage 實作前 |
| Calendar 時間 | 上午／下午定義、搜尋工作時段、候選粒度、7 天邊界（是否含第七天）、跨日與重複事件、busy 資訊處理 | Calendar／Parser 排程功能前 |
| Pending | 切換請求如何暫存；唯讀插入是否重設逾時；歧義欄位；跨頻道操作；併發與原子確認 | Workflow 寫入功能前 |
| API 寫入可靠性 | Calendar 逾時或重啟處於 EXECUTING 時的查核、冪等鍵、避免重複新增 | 首次開放 Calendar 寫入前 |
| Reminder | Record A/B、狀態與唯一鍵；同步時間／範圍、已過提醒時間的處理、重試與補發、資料清理 | Reminder 實作前 |
| Discord | 允許操作的頻道範圍、跨頻道完成時 `channelId` 的來源、互動按鈕回應方式 | 對應功能前 |
| LLM | 模型與 SDK、精確 schema、錯誤與備援格式、事實不一致時的 fallback | Parser／Generator 實作前 |

不必在初始化專案時完成以上所有問題；但不要讓 Codex 在實作相關功能時自行替產品定案。若有暫用預設值，記錄在 Task 或 decision log。

## 9. 建議實作順序（每次只做一個小 Task）

這是為了現在開始動手而提出的實作順序，並非已經實作或測試過的結果。各 Task 以可驗收成果為主，而非一次建立所有模組。TypeScript / Node.js、discord.js、Gemini 為既有方向；實際版本與 package manager 依專案環境選定，不在本文件鎖定未確認版本。

| Task | 範圍 | 完成條件（AC 摘要） |
|---|---|---|
| T01 | Project bootstrap + Discord read/write smoke test | Bot 可登入、只處理授權 user ID、在原頻道回覆測試文字；Token 不入 Git；build/typecheck 可執行 |
| T02 | Calendar read adapter | 讀取指定區間、正規化 timed events、排序與 API 錯誤測試；不寫入 Calendar |
| T03 | 查詢垂直切片 | MessageHandler → ConversationManager → Parser → WorkflowManager → Calendar → Generator → Discord；例如「明天有什麼事」，正確列結果；不做新增 |
| T04 | Pending Action + Storage | 定義 Base/Payload/狀態及 repository；保存歷史最終狀態；active 篩選與重啟／逾時測試 |
| T05 | 新增草稿與空檔計算 | 多輪補資料、衝突、候選、歧義詢問、版本更新與確認摘要；先 mock 寫入 |
| T06 | 受控 Calendar 新增 | 確認、權限、版本、併發、重複執行及結果不明查核先完成；再接真實寫入，保存 event metadata；先用測試行事曆 |
| T07 | Reminder 最小切片 | 確定 Record schema 與排程政策，註冊 T-10/T、原頻道發送、LLM 模板備援、記錄結果與去重 |
| T08 | Reminder 同步＋部分失敗 | Direct Call、每日／啟動同步、發送前驗證、重試／恢復，不重複新增事件或發送已知 SENT 提醒 |
| T09 | 刪除與 Pending 切換 | 7 天預設搜尋、0/1/多筆、最新確認、刪除前再驗證、移除提醒；唯讀插入與新操作切換 |
| T10 | 端到端驗收 | 完整真實流程、未授權、舊確認、重啟、外部修改、Calendar/LLM/Discord 故障；確認 V1 達成產品範圍 |

T06 若 Reminder 尚未接通，只是開發階段的受控 Calendar 測試，不得把它當成可用的完整產品。Calendar 與 Reminder 都通過驗收後才算 V1 完整。

### 9.1 最低必要的驗收案例

- 明天查詢有／無事件，按時間排序，不擅自提供工作建議；未授權者不讀取。
- 「明天下午安排兩小時讀 paper」→ 候選 →「三點半」→ 確認；確認前不寫入。
- 草稿 15:00–17:00 改成四點開始：釐清保留時長或結束時間；舊確認失效。
- 確認前出現新衝突：不建立重疊事件，重新選擇；同一確認按多次也只執行一次。
- 「把讀 paper 刪掉」無日期：只在預設 7 天範圍搜尋；0 筆詢問、1 筆確認、多筆選擇；目標外部修改須重新確認。
- Pending 中插入唯讀查詢不覆蓋草稿；新寫入先詢問切換；五分鐘逾時保留 EXPIRED 歷史並通知。
- 手動 Calendar 事件不提醒；Bot 事件在原頻道收到兩次提醒；外部刪除或改時後不發舊提醒。
- Calendar 新增成功而提醒建立失敗：不回滾、不重新新增，重試後回報部分成功；後續同步補建尚未到期提醒。
- 重啟後恢復有效 Pending、重建未到期 Job、不重複發送已知 SENT；`EXECUTING` 結果不明不盲目重跑。
- Generator 失敗有模板；Discord 發送失敗不標為 SENT；錯誤訊息不洩露 Token。

## 10. 現在就可以做：第一個 Codex Task

先建立新的空 Git repository，把本文件放進 `docs/`。如已有空專案則沿用其根目錄；不要覆蓋舊專案。以下是一個可直接交給 Codex 的起步指令，僅建立最小技術骨架。

```text
請先閱讀 docs/discord_scheduler_v1_implementation_guide.md。
本次只執行 T01：Project bootstrap + Discord smoke test。

目標：建立可執行的 Node.js + TypeScript Discord Bot，
在指定授權使用者發送測試訊息時，於原文字頻道回覆固定測試文字。

範圍：
1. 檢查現有目錄與環境，建立最小 TS 專案、必要依賴及 npm scripts。
2. 封裝 Discord Client 的登入與 Message Listener；忽略 Bot 自身及未授權使用者。
3. 將訊息發送封裝為 Notification Service，先不實作完整 Message Handler。
4. 使用環境變數讀取 DISCORD_BOT_TOKEN、ALLOWED_DISCORD_USER_ID；
   提供 .env.example（只有 placeholder）、.gitignore、README 啟動指引。
5. 提供 build/typecheck 與可執行的最小測試；列出 Discord 端須手動設定的權限或 intents。

限制：
- 不實作 Google Calendar、Gemini、SQLite、Pending Action、Reminder、Persona 或其他 T02 以後功能。
- 不建立未使用的複雜架構；不改寫需求文件；不自行決定 TBD 的產品行為。
- 不提交 Token，不要求我把 Token 貼在對話中，不輸出敏感環境變數。
- 如果環境有不確定之處，先說明實際限制；不要宣稱未執行的測試已通過。

驗收：
- 安裝依賴後能通過 typecheck/build。
- 設定自己的 Bot token 與授權 ID 後，Bot 可登入私人測試伺服器。
- 授權使用者輸入測試訊息，Bot 在同一頻道回覆；其他使用者不觸發。
- 最後列出新增／修改檔案、各檔案用途、呼叫順序、測試指令及實際結果。

請只完成此 Task，完成後停止，不自動實作下一個 Task。
```

T01 中的固定測試文字不是把產品回覆改成固定模板；只是暫時驗證 Discord 連線及發送能力。測試訊息的觸發文字由 T01 明確指定並記錄即可。真實 Discord smoke test 需要使用者配置 Bot 及私人伺服器權限，不能以本地 build 成功取代。

### 每次 Codex 完成後自己 review 的四個問題

1. 我能否說明每個新增檔案負責什麼，為什麼放在這個模組？
2. 我能否沿著一筆輸入，指出資料如何流動、哪裡做決策、哪裡有副作用？
3. 它是否擅自多做了下一階段的功能，或替我決定了尚未確認的規則？
4. 我是否親自執行測試，知道成功與失敗時各會發生什麼？

如果不能回答，不急著進入下一個 Task。先釐清這次的程式碼，再往下做。這份總綱是開發基線，不是交給 Codex 一次生成全專案的 prompt。
