# Discord AI 排程管家｜V1 模組設計（Module Design）

> **文件類型**：System Design / Module Responsibilities & Dependencies  
> **文件狀態**：模組責任已確認，待 Data Model / Interface Contract  
> **版本**：0.1.0  
> **整理日期**：2026-12-02  
> **對應文件**：[01_requirements_v1.md](01_requirements_v1.md)｜[02_system_data_flow_v1.md](02_system_data_flow_v1.md)

## 0. 文件目的

本文件回答 **「系統分成哪些模組、各自負責什麼、模組之間如何合作」**，作為後續資料模型、介面契約與 Codex 任務拆解的依據。

- Requirements：定義 What / Why 與驗收條件。
- System Data Flow：定義資料流與執行順序。
- Module Design：定義責任、邊界及主要依賴關係。
- Data Model / Interface Contract（下一階段）：定義資料結構、Function 輸入輸出、狀態與失敗型態。

本文件不指定最終檔案樹。圖中的子元件表示邏輯責任，不要求每一個方塊都實作成獨立 class、service 或檔案。

## 1. 設計原則與 V1 範圍

1. **以系統提供的能力劃分模組**：依業務責任而非呼叫哪一個 API 來分類。例如空檔搜尋雖然主要是時間區間計算，仍屬 Calendar Module 的能力。
2. **Separation of Concerns**：區分流程協調、語意解析、業務決策、資料存取及平台操作。
3. **Information Hiding**：對外提供必要介面，內部 API、SQL、演算法等細節由各模組封裝。
4. **確定性程式擁有操作權**：LLM 只解析與生成自然語言，不決定權限、寫入、空檔或提醒觸發時間。
5. **Calendar 與 Reminder 都是產品核心**：安排事件與降低開始行動的阻力同樣重要。V1 驗證技術可行性，不宣稱已證實改善拖延。
6. **Google Calendar 是事件唯一權威來源**：本地不另存一份完整 Calendar。
7. **控制 V1 規模及理解債**：只做單一使用者所需能力；有確定需求才增加抽象層，不預先導入 Event Bus、多平台通知或偏好管理系統。

## 2. 模組總覽

| 模組 | 主要責任 | 主要內部元件／能力 |
|---|---|---|
| Message Handler | 協調使用者觸發的訊息處理流程 | 自然語言入口、按鈕入口 |
| Conversation Manager | 解析前的上下文準備 | 讀取 Pending Action、組合 Parser Input |
| Workflow Manager | 解析後的業務決策與狀態管理 | 驗證、狀態轉移、工具操作、確認、Response Context |
| LLM Module | 自然語言解析與生成 | Parser、Response Generator、LLM Client |
| Calendar Module | 行事曆管理 | Query、Create、Delete、Availability、Google Calendar Client、時間運算 |
| Reminder Module | 提醒排程、同步及執行 | Scheduler、Reminder Service、Reminder Sync |
| Storage Module | 本地資料存取與持久化 | Pending Task Repository、Reminder Repository、Database Client |
| Discord Module | Discord 平台連線及互動 | Discord Client、Message Listener、Interaction Listener、Notification Service |

```mermaid
flowchart TB
    U[Discord 使用者]
    subgraph DC[Discord Module]
        IN[Message / Interaction Listener]
        OUT[Notification Service]
        CLIENT[Discord Client]
        CLIENT --> IN
        OUT --> CLIENT
    end
    H[Message Handler]
    CM[Conversation Manager]
    W[Workflow Manager]
    subgraph LLM[LLM Module]
        P[Parser]
        G[Response Generator]
        LC[LLM Client]
        P --> LC
        G --> LC
    end
    subgraph CAL[Calendar Module]
        C[Calendar Service]
        C --> GC[Google Calendar Client]
        C --> A[Availability / Time Utilities]
    end
    subgraph REM[Reminder Module]
        Q[Scheduler]
        S[Reminder Sync]
        R[Reminder Service]
        S --> Q
        S --> R
        Q -->|時間觸發| R
    end
    subgraph STORE[Storage Module]
        PT[Pending Task Repository]
        RR[Reminder Repository]
        DB[(Database Client / Local DB)]
        PT --> DB
        RR --> DB
    end
    U <--> CLIENT
    IN --> H
    H --> CM
    H --> P
    H --> W
    H --> G
    H --> OUT
    CM --> PT
    W --> PT
    W --> C
    W -->|Calendar 變更成功後直接呼叫| S
    S --> C
    R --> C
    R --> RR
    R --> G
    R --> OUT
    GC --> API[Google Calendar API]
    LC --> GEM[Gemini API]
```

箭頭表示主要呼叫或平台互動關係，不代表所有回傳值或執行順序。啟動組裝、定時工作註冊與各子元件介面細節在後續定義；Runtime Flow 見 02 文件。

## 3. 各模組的責任與邊界

### 3.1 Message Handler

**定位**：使用者觸發流程的協調入口（Orchestrator）。不依賴 Discord SDK 的原始物件進行業務處理。

- 自然語言：依序呼叫 Conversation Manager → Parser → Workflow Manager → Response Generator → 訊息發送介面。
- 按鈕：接收已結構化的操作指令，跳過 Conversation Manager 與 Parser，直接交由 Workflow Manager；需要自然語言回覆時共用 Response Generator。
- 將執行結果、回覆文字與系統決定的按鈕交給 Discord Module 發送。

**不負責**：決定行程是否可寫入、Pending Action 狀態如何轉換、提醒排程或平台 API 細節。

**主要依賴**：Conversation Manager、Parser、Workflow Manager、Response Generator、Notification Service。

### 3.2 Conversation Manager

**定位**：LLM 解析前的上下文準備。

- 讀取目前的 Pending Action 與必要欄位。
- 將最新自然語言訊息、相關結構化狀態、目前時間／時區等資訊整理成 Parser Input。
- V1 不預設傳送完整歷史對話。

**不負責**：呼叫 Parser 之後的業務決策、更新或清除 Pending Action、執行 Calendar API。Pending Action 的到期與狀態轉移由 Workflow Manager 控管。

**主要依賴**：Pending Task Repository（唯讀）。

### 3.3 Workflow Manager

**定位**：系統業務邏輯及操作狀態的管理者。

- 驗證 Parser 結果、授權、必要欄位及目前狀態；處理結構化按鈕指令。
- 管理單一主要 Pending Action 的建立、補充、確認、取消、切換及五分鐘逾時。
- 唯讀請求可以插入而不覆蓋既有草稿；新寫入操作須先取得切換或繼續的選擇。
- 確認最新草稿、有效期限與操作識別資訊，避免舊按鈕或重複確認造成不當寫入。
- 透過 Calendar Service 查詢、搜尋空檔、檢查衝突或執行已確認的新增／刪除。
- Calendar 變更成功後直接呼叫 Reminder Sync，分別處理 Calendar 與 Reminder 結果。
- 保存／更新／清除 Pending Action，整理經驗證的 Response Context 與可用操作，交回 Message Handler。

**不負責**：直接呼叫 Google 或 Discord SDK、底層資料庫操作、撰寫自然語言回覆或自行運算所有時間區間。

**主要依賴**：Pending Task Repository、Calendar Service、Reminder Sync。

> Message Handler 決定技術呼叫順序；Workflow Manager 決定業務流程與可執行操作；Conversation Manager 決定解析需要哪些上下文。三者不合併為一個包辦所有事情的 Manager。

### 3.4 LLM Module

**定位**：自然語言理解與表達的共用能力。

| 子元件 | 責任 |
|---|---|
| Parser | 管理解析 Prompt、結構化輸出驗證；提取意圖、欄位及與目前 Pending Action 的關係 |
| Response Generator | 依已驗證的 Response Context 生成自然語言回覆或提醒；失敗時提供固定模板備援 |
| LLM Client | 封裝共用 API 呼叫、模型設定、逾時、錯誤、重試及用量紀錄能力 |

Parser 與 Response Generator 可以使用同一個 Gemini 服務，但分別擁有自己的 Prompt、Schema 和模型參數。將兩者分離有助於維護與除錯，並共用底層 API Client，避免重複處理技術細節。

**不負責**：實際工具操作、狀態轉移、決定提醒時間／頻道、編造事件結果或候選空檔。LLM 不決定按鈕可執行的操作。

**主要依賴**：Gemini API（透過 LLM Client）。

### 3.5 Calendar Module

**定位**：對外提供完整的行事曆管理能力。

| 能力／子元件 | 責任 |
|---|---|
| Query | 查詢指定日期範圍或特定事件，取得必要事件資訊 |
| Create | 新增已確認的事件，附帶 Bot 來源與提醒頻道標記 |
| Delete | 刪除指定且已確認的 Calendar Event |
| Availability | 查詢可容納指定時長的連續空檔；檢查指定時間衝突 |
| Google Calendar Client | 封裝 Calendar API、授權、資料存取與 API 錯誤處理 |
| Time Utilities | 確定性的時間區間運算、重疊判斷與空檔計算 |

Availability 放在 Calendar Module 而非獨立 Scheduling Service，因為它屬行事曆能力。Workflow Manager 不需要知道某個方法究竟呼叫 API 或執行純演算法。搜尋時段、時間粒度及特殊事件規則仍待定。

**不負責**：對話狀態、是否已取得有效使用者確認的業務決策、LLM 解析或排程通知。

**主要依賴**：Google Calendar API。

Bot 建立事件時保存的 private Extended Properties（概念資料，非最終型別）：

```json
{
  "extendedProperties": {
    "private": {
      "createdBy": "discord-scheduler",
      "eventType": "event",
      "channelId": "123456789"
    }
  }
}
```

查詢與衝突檢查不只看 Bot 標記事件；只有提醒功能依來源標記篩選。`eventType` 為 V2 等後續功能預留，V1 不依類型改變提醒策略。

### 3.6 Reminder Module

**定位**：獨立於使用者訊息觸發的主動提醒能力；也是 V1 核心產品功能。

| 子元件 | 責任 |
|---|---|
| Scheduler | 管理記憶體內 Scheduled Jobs；指定時間到達時觸發；註冊、更新、取消工作 |
| Reminder Service | 判斷是否需提醒、計算 T-10 / T 時間、發送前驗證事件、檢查發送狀態、生成與發送提醒、記錄結果 |
| Reminder Sync | 每日／啟動／Bot 新增或刪除後校正待發提醒；比較最新事件及既有狀態、補建或取消 Job |

**V1 固定提醒規則**：僅 Bot 建立且有來源標記的事件；開始前 10 分鐘及開始當下各一次；發到建立事件的 Discord 頻道；透過 Response Generator 生成自然語言，失敗時用固定模板；不提供自訂、DM 選擇、任務完成按鈕。

**不負責**：解析使用者自然語言、處理 Pending Action、管理完整事件資料或任務完成進度。

**主要依賴**：Calendar Service、Reminder Repository、Response Generator、Notification Service。

#### 排程及恢復

- Calendar 新增／刪除成功後，由 Workflow Manager 直接呼叫 Reminder Sync（方案 A：Direct Call）。V1 不引入 Event Bus。
- 每日定時校正及 Bot 啟動同步，由 Reminder Sync 依 Calendar 資訊與發送紀錄重建未到期且未發送的 Job。
- Job 只存在 Memory；已發送狀態持久化。重啟可能發生於正式運行，不僅是開發期間。
- 每次提醒前重新取得事件資訊，確認事件仍存在、標記／開始時間／頻道仍適用，避免依過期資料發送。
- 同步不需要 LLM；到達提醒時間且通過檢查才呼叫 Response Generator。

#### 部分失敗（Partial Failure）

Calendar 與 Reminder 是獨立的操作結果，而不是主功能與可有可無的附加功能。

| 狀況 | V1 處理方式 |
|---|---|
| Calendar 明確新增失敗 | 不建立提醒，不宣稱事件已建立 |
| Calendar 成功、Reminder 成功 | 回報完整成功 |
| Calendar 成功、Reminder 暫時性失敗 | 只對失敗的提醒建立操作額外重試一次；不得重新新增 Calendar Event |
| 重試後仍失敗或不可重試錯誤 | 保留 Calendar Event、記錄錯誤、明確回報部分成功；後續同步嘗試補建未到期提醒 |
| 提醒文字生成失敗 | 使用固定模板，不因 LLM 失敗而放棄發送 |
| Discord 發送失敗 | 記錄錯誤，不標記為已成功發送；發送重試／補發政策待決 |

```mermaid
flowchart TD
    A[使用者有效確認] --> C[Calendar 新增]
    C -->|明確失敗| F[回報 Calendar 失敗]
    C -->|成功| R[建立提醒]
    R -->|成功| OK[完整成功]
    R -->|暫時性錯誤| T[僅重試提醒一次]
    R -->|不可重試錯誤| PF[回報部分成功並記錄錯誤]
    T -->|成功| OK
    T -->|仍失敗| PF
    PF --> SY[後續每日或啟動同步補建未到期提醒]
```

重試建立 Job 須避免同一事件、時間版本、提醒階段重複註冊。具體識別鍵及併發策略留至 Data Model / Interface Contract。Calendar API 寫入結果不明（例如逾時）不同於明確失敗，其查核及冪等性另待決。

**已知限制**：每日同步前已到期的提醒可能漏發；外部提前事件可能漏提醒；啟動時 Calendar 不可用會延遲恢復；Discord 發送與本地紀錄無法天然原子化，不能保證 exactly-once。這些限制不表示提醒驗收可以省略。

### 3.7 Storage Module

**定位**：提供業務導向的 Repository，封裝底層持久化方式。

| 子元件 | 責任 |
|---|---|
| Pending Task Repository | 讀取、新增、更新、清除 Pending Action 與必要資料 |
| Reminder Repository | 查詢、保存及更新提醒發送紀錄與狀態 |
| Database Client | 資料庫連線、初始化及共用存取能力 |

Conversation Manager 讀取 Pending Task Repository；Workflow Manager 讀寫該 Repository；Reminder Module 使用 Reminder Repository。Repository 不決定操作如何轉換狀態、何時逾時或何時發送。

| 資料 | 儲存位置 | 重啟策略 |
|---|---|---|
| Calendar Event（含來源、類型、頻道） | Google Calendar | 重新查詢 |
| Pending Action（含草稿、期限、版本） | 本地持久化 | 恢復有效草稿，清理逾時者 |
| Reminder Job | Memory | Calendar 與發送紀錄重建 |
| Reminder Record | 本地持久化 | 讀取紀錄，防止不必要的重複發送 |
| LLM Input / Output | Memory（當次流程） | 不要求恢復完整內容 |
| System Config | 設定檔／環境變數 | 啟動時載入；保護憑證 |

**底層技術建議：SQLite（尚未定案）**。不需要獨立資料庫服務，且交易與查詢能力適合小型單使用者應用中兩條可能同時讀寫的流程。JSON File 與 PostgreSQL 曾作為對照；正式選擇、Schema、清理策略後續確認。

> 「Pending Task」是尚未完成的 Calendar 操作，不是 V2 的工作待辦。文件沿用需求中的 Pending Action 表示該資料實體，Repository 暫沿用 Pending Task Repository 名稱，後續統一程式識別字。

### 3.8 Discord Module

**定位**：Discord 平台的輸入／輸出邊界（Adapter）。

| 子元件 | 責任 |
|---|---|
| Discord Client | Bot 登入、連線、平台 API 與 SDK 物件管理 |
| Message Listener | 接收自然語言訊息，驗證授權使用者後交給 Message Handler |
| Interaction Listener | 接收確認、取消、選擇等按鈕事件，驗證授權並轉成結構化指令 |
| Notification Service | 封裝發送訊息能力，將回覆或主動提醒送到指定 Discord 頻道 |

V1 只需支援指定頻道的發送能力。一般回覆使用本次互動的回覆目標，提醒使用事件的 `channelId`。Notification Service 放在 Discord Module 下，不另建跨平台通知系統。一般按鈕互動的回應方式及呈現細節留至 Interface Contract。

**不負責**：理解自然語言、判斷是否可新增／刪除事件、改變 Pending Action 狀態或決定提醒策略。按鈕有效性（對應最新草稿、期限與操作狀態）由 Workflow Manager 再次驗證。

**主要依賴**：Discord 平台、Message Handler（輸入入口）。

## 4. 三條觸發流程及 LLM 使用原則

```mermaid
flowchart TD
    A[自然語言] --> ML[Message Listener]
    B[按鈕] --> IL[Interaction Listener]
    T[時間到達] --> Q[Scheduler]
    ML --> H1[Message Handler：文字入口]
    IL --> H2[Message Handler：按鈕入口]
    H1 --> CM[Conversation Manager]
    CM --> P[LLM Parser]
    P --> W[Workflow Manager]
    H2 --> W
    W -. 必要時 .-> C[Calendar Service]
    W -. 變更成功後 .-> S[Reminder Sync]
    Q --> R[Reminder Service]
    R -. 發送前驗證 .-> C
    W --> G[Response Generator]
    R --> G
    G --> N[Notification Service]
    N --> D[Discord Client / 平台]
```

此圖為簡化資料流；Response Generator 的回傳由 Message Handler 或 Reminder Service 接收，再呼叫 Notification Service，並非 Response Generator 自己發送。Conversation Manager 的上下文也由 Message Handler 轉交 Parser。

| 觸發類型 | Parser | Response Generator | 說明 |
|---|---:|---:|---|
| 自然語言輸入 | 1 | 1 | 正常解析與回覆各一次 |
| 按鈕互動 | 0 | 1（需自然語言回覆時） | 指令已結構化，程式驗證即可 |
| 定時提醒 | 0 | 1（實際發送時） | 系統已有經驗證的事件資訊 |
| Calendar 同步／無需發送的定時工作 | 0 | 0 | 確定性程式執行 |

次數是正常邏輯呼叫數，不計底層重試。按鈕不使用 LLM 解析；自然語言輸出（包括提醒與按鈕後的文字回覆）仍沿用既有 Response Generator 設計。

## 5. 決策紀錄

| ID | 已確認決策 | 理由 |
|---|---|---|
| MD-01 | Message Handler 獨立於 Discord Module | 核心流程不直接依賴平台 SDK |
| MD-02 | Conversation Manager 與 Workflow Manager 分開 | 分離解析前上下文與解析後業務決策 |
| MD-03 | Parser／Response Generator 分開，共用 LLM Client | 責任不同，維護及除錯較清楚 |
| MD-04 | Availability 放在 Calendar Module | 依業務能力而非技術呼叫劃分模組 |
| MD-05 | 主動提醒為獨立時間觸發流程 | 不必等待使用者傳訊息 |
| MD-06 | 提醒使用 Response Generator，模板備援 | 共用生成能力，失敗仍有可發送內容 |
| MD-07 | V1 原始頻道提醒，固定 T-10 / T | 個人伺服器測試，避免範圍膨脹 |
| MD-08 | Notification Service 放在 Discord Module | 封裝 Discord 發送能力，不預設跨平台 |
| MD-09 | Calendar 變更後 Direct Call Reminder Sync | 呼叫明確且目前僅一個接收方 |
| MD-10 | 部分失敗採 Retry + Recovery，不回滾成功事件 | Calendar 與 Reminder 都重要，保留成功部分並恢復失敗部分 |
| MD-11 | Reminder Job 不持久化 | 可從 Calendar 與發送紀錄重建 |
| MD-12 | 按鈕不經 LLM Parser | 結構化意圖，無需自然語言解析 |

## 6. 不納入 V1 的延伸構想（Backlog）

- 自訂提醒提前時間、DM／指定頻道選擇、個別事件提醒設定、使用者預設偏好及首次設定引導（V2 評估）。
- Persona 提醒、開始／完成回報、延後提醒、進度追蹤（V2）。
- 每日早報及晚報（V2 之後 nice-to-have）。
- 多使用者 OAuth、跨平台通知、Event Bus 等均非目前必要實作；不預先承諾版本。

## 7. 待決事項與下一階段

模組責任已確認，不代表所有實作細節均已定案。以下內容須在相關實作前完成設計：

| 待決事項 | 預計處理階段 |
|---|---|
| Pending Action 狀態、欄位、版本及來源頻道；跨頻道確認的來源定義 | Data Model |
| Reminder Record 識別鍵（事件 ID、時間版本、提醒階段等）與發送狀態 | Data Model |
| SQLite 是否正式採用、Schema、資料清理 | Data Model |
| Parser Input / Output、Response Context、Button Command 的正式型別 | Data Model / Interface Contract |
| 模組公開方法、輸入輸出、錯誤型態與重試責任 | Interface Contract |
| 搜尋時段、候選時間粒度、全天／跨日／重複事件 | Requirements Review / Interface Contract |
| 同步時間、查詢窗口、補發政策、啟動同步及發送重試 | Requirements Review / Interface Contract |
| Pending 五分鐘逾時、唯讀插入計時、逾時通知目標及併發規則 | Data Model / Interface Contract |
| Calendar 寫入結果不明、重複確認、重啟中斷及發送冪等策略 | Interface Contract / Test Design |
| Discord 授權頻道、發送權限、互動回應、OAuth 與部署 | Interface Contract / Implementation |

下一步：**Data Model → Interface Contract → Task Breakdown → Implementation & Review**。每項 Codex Task 應有明確範圍、輸入／輸出、不可修改的責任邊界及可驗收測試；不直接將此文件視為完整實作規格。
