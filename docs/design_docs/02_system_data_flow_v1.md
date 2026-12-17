# Discord AI 排程管家｜V1 系統資料流與架構草案

> **文件類型**：System Design / Architecture & Runtime Flows  
> **文件狀態**：Draft，已同步 Module Design 決策，待 Data Model / Interface Contract  
> **版本**：0.2.0  
> **整理日期**：2026-12-02  
> **對應需求**：[01_requirements_v1.md](01_requirements_v1.md)｜[03_module_design_v1.md](03_module_design_v1.md)

## 0. 文件目的與圖表使用方式

本文件回答 **「資料怎麼流、元件如何合作、誰擁有決策權」**，不同於需求文件回答的 **「使用者要什麼」**。圖表以 Mermaid 撰寫，適合 GitHub 的 Markdown 預覽。

- **Context / Component View**：說明邊界與主要責任；是*靜態*觀點。
- **Sequence / Runtime View**：說明一個情境中依序誰呼叫誰；是*動態*觀點。
- **State Diagram**：說明 Pending Action 可以在哪些狀態之間轉換。

> 這是架構草案，不是最終檔案目錄，也不等於已經決定所有 Function 或 Interface。

## 1. 系統上下文（System Context）

```mermaid
flowchart LR
    User[授權使用者] <-->|自然語言 / 按鈕 / 頻道提醒| Discord[Discord 平台]
    Discord <-->|訊息事件 / 訊息發送| Bot[Discord AI 排程管家]
    Bot <-->|事件 CRUD / 查詢| GC[Google Calendar API]
    Bot <-->|Parser / Response 請求| LLM[Gemini LLM API]
    Bot <-->|Pending Action / Reminder Record| DB[(本地持久化儲存)]
```

**信任邊界**：只有已授權 Discord 使用者能存取指定 Calendar；外部 LLM 回傳內容一律視為待驗證資料；寫入操作由系統確認機制控管。

## 2. 主要元件與責任（Building Block View）

```mermaid
flowchart TB
    D[Discord Module] --> H[Message Handler]
    H --> CM[Conversation Manager]
    H --> P[LLM Parser]
    H --> W[Workflow Manager]
    H --> R[Response Generator]
    H --> N[Notification Service]
    CM --> S[(Pending Task Repository)]
    W --> S
    W --> C[Calendar Service]
    W --> SY[Reminder Sync]
    C --> GC[Google Calendar API]
    C --> FS[Availability / Conflict Rules]
    SY --> C
    SY --> RS[Reminder Service]
    SY --> Q[Scheduler]
    Q --> RS
    RS --> C
    RS --> RR[(Reminder Repository)]
    RS --> R
    RS --> N
    N --> DC[Discord Client]
    P --> LC[LLM Client]
    R --> LC
    LC --> LLM[Gemini API]
```

八個頂層模組的完整責任與內部分工見 [03_module_design_v1.md](03_module_design_v1.md)。此圖為主要呼叫關係，Scheduler 的註冊／觸發、Discord Client 初始化等細節省略；Reminder Service 與 Scheduler 的具體內部介面留待後續定義。

**LLM 次數決策**：正常自然語言操作為 Parser 一次、Response Generator 一次；按鈕不經 Parser，若需自然語言回覆可共用 Response Generator；主動提醒不經 Parser，需發送時呼叫 Response Generator 一次。同步不使用 LLM，生成失敗以固定模板備援。次數指正常邏輯呼叫，不含技術重試。

## 3. 流程 A：使用者主動操作（Runtime Flow）

### 3.1 一般訊息流程

```mermaid
sequenceDiagram
    actor U as 使用者
    participant D as Discord Module
    participant H as Message Handler
    participant M as Conversation Manager
    participant S as Pending Task Repository
    participant P as LLM Parser
    participant W as Workflow Manager
    participant C as Calendar Service
    participant Y as Reminder Sync
    participant R as Response Generator
    U->>D: 自然語言訊息
    D->>D: 驗證授權使用者
    D->>H: 訊息 / userId / channelId
    H->>M: 準備解析上下文
    M->>S: 讀取目前 Pending Action
    S-->>M: state / draft / expiry
    M-->>H: 最新訊息 + 必要上下文
    H->>P: 解析自然語言
    P-->>H: 結構化意圖 / 欄位 / 關聯
    H->>W: 解析結果及操作上下文
    W->>S: 讀取／驗證最新狀態
    opt 需要唯讀查詢或已完成確認的寫入
        W->>C: 查詢 / 檢查 / 已授權執行
        C-->>W: 執行結果
        opt Calendar 新增或刪除成功
            W->>Y: 直接更新提醒安排
            Y-->>W: 提醒處理結果
        end
    end
    W->>S: 保存或清除 Pending Action
    W-->>H: Response Context（事實＋回覆目的）
    H->>R: 生成自然語言回覆
    R-->>H: 回覆內容（必要時模板備援）
    H->>D: 透過 Notification Service 回覆／附上按鈕
    D-->>U: Discord 回覆
```

> LLM 不擁有工具執行權。Workflow Manager 驗證授權、狀態與確認版本。按鈕及實際可執行操作由程式決定，不由 Response Generator 創造；回覆必須保留已驗證事實。

### 3.2 多輪新增事件（明天下午讀 Paper）

```mermaid
sequenceDiagram
    actor U as 使用者
    participant D as Discord Module
    participant H as Message Handler
    participant M as Conversation Manager
    participant P as Parser
    participant W as Workflow Manager
    participant C as Calendar Service
    participant S as Pending Task Repository
    participant Y as Reminder Sync
    participant R as Response Generator
    U->>D: 明天下午幫我排兩小時讀 paper
    D->>H: 授權後轉交文字訊息
    H->>M: 準備上下文
    M->>S: 查詢 Pending Action
    M-->>H: 上下文
    H->>P: 解析文字
    P-->>H: create_event / title / date / period / duration
    H->>W: 解析結果
    W->>C: 查詢當天下午 / 計算合適空檔
    C-->>W: 候選時段
    W->>S: 保存草稿，等待選擇時間（5 分鐘）
    W-->>H: 請選時段的 Response Context
    H->>R: 生成回覆
    R-->>H: 回覆文字
    H->>D: 發送
    D-->>U: 候選時段，請選擇
    U->>D: 那就三點半吧
    D->>H: 授權後轉交文字訊息
    H->>M: 準備上下文
    M->>S: 讀取草稿
    M-->>H: 上下文
    H->>P: 解析文字與上下文
    P-->>H: continue / startTime=15:30
    H->>W: 解析結果
    W->>C: 檢查 15:30–17:30 衝突
    C-->>W: 可用 / 衝突結果
    W->>S: 更新草稿，等待確認
    W-->>H: 完整確認摘要
    H->>R: 生成回覆
    R-->>H: 回覆文字
    H->>D: 發送摘要與確認按鈕
    D-->>U: 確認新增嗎？
    U->>D: 按下確認
    D->>H: 授權後轉交結構化指令
    Note over H,W: 跳過 Conversation Manager 與 Parser
    H->>W: 確認操作（含識別資訊與版本）
    W->>S: 驗證最新草稿與有效期限
    W->>C: 再檢查衝突並新增（含 Bot 標記與 channelId）
    C-->>W: 新增結果 / Event ID
    opt Calendar 新增成功
        W->>Y: 建立提醒（暫時性失敗只重試提醒一次）
        Y-->>W: 提醒處理結果
    end
    W->>S: 結束本次操作（結果不明情境另待設計）
    W-->>H: 分別回報 Calendar / Reminder 結果
    H->>R: 生成回覆
    R-->>H: 回覆文字
    H->>D: 發送
    D-->>U: 回覆操作結果
```

**空檔搜尋邏輯**：從 Calendar 取得已占用時段，以確定性演算法找出能容納需求時長的連續空檔；候選時段在明確的搜尋範圍內**全部列出**。時間範圍、粒度、全天事件政策尚待確定。

### 3.3 插入唯讀請求與切換寫入操作

- Pending `create_event` +「星期五有什麼行程？」 → 可唯讀查詢；**保留**原 Pending Action。
- Pending `create_event` +「幫我刪星期五的會議」 → 不立刻刪除；先詢問「繼續原操作／取消並切換」。
- 「那就三點半吧」在 `awaiting_start_time` → 由 Parser 結合 Pending 判斷為補充時間。
- 語意仍不確定 → 要求釐清；**不得直接把解析出的時間塞進缺少欄位**。

### 3.4 按鈕互動流程

Interaction Listener 驗證授權 → Message Handler → Workflow Manager（檢查操作 ID、版本、期限及狀態）→ 必要的 Calendar / Reminder 操作 → Response Generator（自然語言回覆）→ Notification Service。按鈕不呼叫 Parser；舊按鈕、逾時與重複觸發不得導致寫入。具體識別欄位尚待 Data Model 設計。

## 4. Pending Action 狀態模型

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Collecting: 收到新增／刪除意圖
    Collecting --> Collecting: 補充資料或唯讀插入後返回
    Collecting --> AwaitingConfirmation: 資料足夠且已驗證
    Collecting --> Switching: 收到新寫入意圖
    AwaitingConfirmation --> Switching: 收到新寫入意圖
    Switching --> Collecting: 保留原操作並繼續
    Switching --> Collecting: 取消原草稿並啟動新操作
    AwaitingConfirmation --> Collecting: 修改草稿內容
    AwaitingConfirmation --> Executing: 有效確認最新草稿
    Executing --> Idle: 執行完成並回報
    Collecting --> Idle: 明確取消／逾時
    AwaitingConfirmation --> Idle: 明確取消／逾時
    Switching --> Idle: 逾時／取消
```

**狀態與操作類型分開**：例如 `action=create_event`, `status=collecting`, `missingFields=[startTime]`；不要以單一字串混合「做什麼」和「做到哪裡」。

### 4.1 Pending 資料草稿（非最終 Contract）

```ts
type PendingAction = {
  ownerDiscordId: string;
  action: "create_event" | "delete_event";
  status: "collecting" | "awaiting_confirmation" | "switching" | "executing";
  draft: Record<string, unknown>;
  candidateSlots?: Array<{ start: string; end: string }>;
  expiresAt: string;
  revision: number; // 每次修改草稿遞增，防止確認舊版本
};
```

實際 TypeScript 型別應再以 Discriminated Union 與驗證 Schema 精煉；這裡只呈現**需要保存的資訊**，不是授權 Codex 直接照抄 `Record<string, unknown>`。

### 4.2 五分鐘逾時與重啟

- Workflow Manager 在系統送出需要使用者回應的問題時建立／更新 `expiresAt`；五分鐘未收到有效回覆，自動取消並通知。
- Bot 啟動後載入 Pending Action；未逾時可繼續，逾時者清理。
- 清理未完成草稿不影響任何已成功建立的 Calendar 事件。
- 若 Bot 已發出寫入 API 但在得到回覆前當機，需設計操作結果查核與冪等性，避免重送造成重複事件（實作前待決）。

## 5. 流程 B：系統主動提醒（Reminder Runtime Flow）

### 5.1 排程建立與同步

```mermaid
sequenceDiagram
    participant W as Workflow Manager
    participant Q as Scheduler
    participant Y as Reminder Sync
    participant C as Calendar Service
    participant RS as Reminder Service
    participant DB as Reminder Repository
    alt Bot 成功新增或刪除事件
        W->>Y: 直接呼叫更新提醒
    else 每日同步或 Bot 啟動
        Note over Q,Y: 啟動時由初始化流程呼叫 Sync
        Q->>Y: 每日定時觸發（或啟動時直接同步）
    end
    Y->>C: 取得所需 Bot 標記事件／確認變更
    C-->>Y: 最新事件資訊
    Y->>RS: 計算 T-10 / T 提醒
    RS->>DB: 檢查既有發送紀錄
    DB-->>RS: 提醒狀態
    RS-->>Y: 所需待發提醒
    Y->>Q: 新增、更新或取消記憶體 Job
    Q-->>Y: 排程結果
    opt 由 Bot 操作觸發
        Y-->>W: 提醒安排結果
    end
```

Calendar 新增成功、提醒建立失敗時不回滾、不重新新增事件。暫時性排程錯誤額外重試一次；仍失敗則記錄並回報部分成功。每日／啟動同步補建未到期且未發送的提醒；同步前到期仍可能漏發。刪除成功後亦直接更新提醒，失敗時由發送前驗證與同步防止依已刪除事件提醒。

### 5.2 時間觸發與發送

```mermaid
sequenceDiagram
    participant Q as Scheduler
    participant RS as Reminder Service
    participant C as Calendar Service
    participant DB as Reminder Repository
    participant R as Response Generator
    participant N as Notification Service
    Q->>RS: 到達提醒時間
    RS->>DB: 檢查該事件／時間版本／提醒階段
    DB-->>RS: 發送狀態
    opt 尚未發送
        RS->>C: 驗證事件存在、標記、開始時間與頻道
        C-->>RS: 最新事件或錯誤結果
        alt 事件有效且提醒仍適用
            RS->>R: 生成提醒 Response Context
            R-->>RS: 提醒文字（失敗使用模板）
            RS->>N: 發送至事件 channelId
            N-->>RS: Discord 發送結果
            RS->>DB: 記錄成功或失敗
        else 已刪除或時間改變
            RS->>RS: 不發送舊提醒；取消或重新同步
        else Calendar 驗證失敗
            RS->>RS: 不宣稱已驗證或發送成功；記錄錯誤
        end
    end
```

### 5.3 資料權威歸屬

| 資料 | 權威來源 | 本地保留 |
|---|---|---|
| 事件名稱、日期、時間 | Google Calendar | 不複製完整事件表 |
| `createdBy`、`eventType`、`channelId` | Calendar Extended Properties（private） | 依排程需要暫存 |
| Pending Action 與期限 | 本地持久化儲存 | 草稿與操作狀態 |
| 提醒是否已發送 | Reminder Repository | Event ID、提醒階段、時間版本、發送結果 |
| Reminder Job | 依 Calendar 與發送紀錄計算 | Memory；重啟重建 |
| LLM 請求與結果 | 當次流程 | Memory；不要求完整歷史持久化 |
| System Config | 設定檔／環境變數 | 啟動時讀取 |

### 5.4 同步策略與限制

1. 每日一次、Bot 啟動時及 Bot 自身新增／刪除成功後校正提醒；發送前再次查核事件。
2. Google Calendar 是事件唯一權威來源；未到期 Job 可重建，不保存整份排程。
3. 外部直接提前事件可能漏提醒；啟動同步失敗也會延遲恢復。V1 不保證即時同步。
4. 同步不需要 LLM；實際提醒才生成文字。Discord 發送失敗不得記為成功。
5. 每次建立／重試排程需避免相同 Job 重複；發送成功與本地寫入不具天然原子性，不能保證 exactly-once。

**待決**：每日同步時間、查詢窗口、漏發補發政策、啟動同步／Discord 發送失敗的重試細節與紀錄清理；見需求文件 Open Questions。

## 6. 模型輸入與輸出資料邊界

### 6.1 Parser Input（概念）

```json
{
  "currentMessage": "那就三點半吧",
  "timezone": "Asia/Taipei",
  "pendingAction": {
    "action": "create_event",
    "status": "collecting",
    "title": "讀 paper",
    "date": "示例日期",
    "durationMinutes": 120,
    "missingFields": ["startTime"]
  }
}
```

### 6.2 Parser Output（概念）

```json
{
  "relationToPendingTask": "continue",
  "intent": null,
  "extracted": { "startTime": "15:30" }
}
```

Parser 回傳的內容都需經過 Schema 驗證與業務檢查；**`intent: null` 不是無法處理，只代表在現有狀態下屬補充資訊**。

### 6.3 Response Context（概念）

```json
{
  "responseType": "ask_confirmation",
  "facts": {
    "action": "create_event",
    "title": "讀 paper",
    "startTime": "15:30",
    "endTime": "17:30"
  },
  "restrictions": ["不得宣稱事件已新增", "不得更改日期與時間"]
}
```

Response Generator 只組織表達方式（可用於自然語言回覆、按鈕回覆及主動提醒），不可創造可用時段、工具結果或確認狀態；必要時以固定模板備援。

### 6.4 部分失敗與提醒 Context（概念，非最終 Contract）

```json
{
  "responseType": "create_result",
  "calendar": {"success": true, "eventId": "event_123"},
  "reminder": {"success": false, "error": "SCHEDULER_ERROR"}
}
```

```json
{
  "responseType": "reminder",
  "facts": {"title": "讀 paper", "startTime": "15:00", "minutesBefore": 10}
}
```

發送目標及操作按鈕由程式控制，不交由 LLM 選擇。部分失敗須保留各項真實結果，不得宣稱提醒已建立。

## 7. 建議測試情境（對應需求）

| Case | 輸入／條件 | 預期 |
|---|---|---|
| T-01 | 「明天有哪些行程？」 | 唯讀、列出時序，不主動推空檔 |
| T-02 | 「明天下午讀 paper 兩小時」 | 查詢可用時段，保存 Pending 草稿 |
| T-03 | 接著「那就三點半」 | 補齊時間並要求確認，不立即新增 |
| T-04 | 修改待確認時間 | 舊版確認作廢，重新呈現摘要 |
| T-05 | 指定時間衝突 | 提供附近全部可用候選時段 |
| T-06 | 刪除請求對應多個事件 | 列出候選，確認具體 Event ID 才刪除 |
| T-07 | Pending 中插入查詢 | 查詢完成且原 Pending 保留 |
| T-08 | Pending 中提出新寫入 | 要求選擇繼續或取消並切換 |
| T-09 | 五分鐘未回覆 | 清理草稿並通知，不影響 Calendar 已有事件 |
| T-10 | Bot 重新啟動 | 恢復有效 Pending、校正提醒狀態 |
| T-11 | Bot 建立事件 | 寫入 `createdBy` 與 `channelId`，在原頻道排 T-10 與 T 提醒 |
| T-12 | 手動建立無標記事件 | 不發 Discord 提醒 |
| T-13 | Calendar 事件已刪除／改時 | 發送前檢查後不依舊時間錯誤提醒 |
| T-14 | Calendar API 失敗 | 不宣稱成功，不繞過確認 |
| T-15 | 未授權 Discord ID | 拒絕讀取與寫入 Calendar |
| T-16 | 最新確認按鈕／舊確認按鈕 | 不呼叫 Parser；僅最新有效確認可寫入 |
| T-17 | Calendar 成功，提醒建立失敗 | 不重複新增、不回滾；限定重試提醒，回報部分成功 |
| T-18 | 後續同步發現缺失的未到期提醒 | 補建且不重複註冊／發送 |
| T-19 | 提醒生成 LLM 失敗 | 固定模板仍能提醒 |
| T-20 | Discord 發送失敗 | 不標記為已成功發送 |
| T-21 | 重啟且 Calendar 仍有待發事件 | 依 Calendar 與本地紀錄重建 Job，不需保存 Job |

## 8. 下一階段：Data Model / Interface Contract

**尚未決定**檔案樹、實際 TypeScript interface、資料庫 Schema、排程 library、LLM SDK 封裝或部署方式。進入實作前建議依序完成：

1. Review 此文件與需求文件的所有 TBD 與矛盾。
2. 設計持久化資料、狀態轉移與流程間的資料模型。
3. 定義每個模組的輸入、輸出、失敗型態與介面契約。
4. 從端到端最小垂直切片拆解 Codex Tasks，附驗收測試。
5. 每個 Task 審查程式碼、測試與決策紀錄，控制理解債。

## 9. 參考

- [arc42 Architecture Documentation](https://docs.arc42.org/)：可客製化的架構文件章節與責任。
- [arc42 Building Block View](https://docs.arc42.org/section-5/)：靜態模組與相依關係。
- [arc42 Runtime View](https://docs.arc42.org/section-6/)：序列圖、狀態機與重要執行情境。
- [C4 Model — Diagrams](https://c4model.com/diagrams)：視圖層級與動態圖的用途。
- [C4 Dynamic Diagrams](https://c4model.com/diagrams/dynamic)：動態互動圖主要展示值得說明的情境，不必每個情境都畫一張。

本文件是參考上述框架的**精簡版專案設計文件**，不宣稱完全採用 C4 標記或完整 arc42 十二章模板。
