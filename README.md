# Discord AI 排程管家 V1

在私人 Discord 伺服器用繁體中文管理單一 Google Calendar，並在行程開始前收到提醒。V1 驗證從提出需求到確認排程與收到提醒的完整流程。

## 功能

- 查詢今天、明天、後天或指定日期區間的定時行程。
- 新增單日行程。可提供起訖時間或持續時間，也能在偏好範圍內選擇空檔。寫入前會再次檢查衝突。
- 刪除一筆有起訖時間的非重複行程。未指定日期時搜尋今天及未來七個完整日曆日。多筆候選可用編號、名稱或時間選擇。
- 在原頻道多輪補充、確認、取消及切換草稿；插入唯讀查詢可保留目前草稿。等待有效回覆的期限為五分鐘。
- Bot 新增的行程在開始前十分鐘與開始當下各安排一次提醒，發送到建立事件的原頻道。
- 使用 SQLite 保存草稿、執行結果及提醒紀錄。啟動及每日同步會校正提醒。啟動時會查證尚未確定的 Calendar 寫入結果。

## 安裝與啟動

需要 Node.js 22.21.0 以上版本、npm，以及具備 Discord、Gemini 與 Google Calendar 權限的測試環境。

```sh
npm ci
npm run build
```

將 [.env.example](.env.example) 複製為 `.env`，在本機填寫設定。系統已存在的環境變數優先。

### Discord

1. 在 Discord Developer Portal 建立應用程式及 Bot。於 Bot 設定啟用 **Message Content Intent**。
2. 使用 Bot 邀請連結將 Bot 加入私人伺服器。讓 Bot 在使用的文字頻道具備 **View Channel** 與 **Send Messages** 權限。
3. 啟用 Discord 開發者模式以複製允許操作的使用者 ID，填入 `ALLOWED_DISCORD_USER_ID`。將 Bot token 填入 `DISCORD_BOT_TOKEN` 並只存放於本機。
4. 啟動後，在私人伺服器的文字頻道輸入 `!smoke`。授權帳號會在同頻道收到測試回覆。

### Google Calendar OAuth

1. 在 Google Cloud 啟用 **Google Calendar API**。設定 OAuth 同意畫面及 Desktop app OAuth client。若專案為 External / Testing，將授權帳號加入 Test users。
2. 下載 Desktop app OAuth JSON 至 `GOOGLE_CALENDAR_CREDENTIALS_PATH`。為測試環境指定專用日曆 ID，並讓 OAuth 帳號擁有該日曆的事件讀寫權限。日曆 ID 可在 Google Calendar 的「設定 → 整合日曆」查看。
3. 在 Google Auth Platform 的 Data Access 加入 `https://www.googleapis.com/auth/calendar.events` 及 `https://www.googleapis.com/auth/calendar.events.freebusy`。前者供查詢及事件寫入，後者供忙碌時段查詢。
4. 執行 `npm run calendar:authorize`，開啟終端顯示的本機網址，在瀏覽器登入正確帳號並完成授權。CLI 將 token 寫到 `GOOGLE_CALENDAR_TOKEN_PATH`，終端會顯示 `Google Calendar authorization saved.`。
5. Token 過期、遭撤銷或曾使用唯讀授權時，確認設定後重跑 `npm run calendar:authorize` 並重啟 Bot。

### Gemini

從 Google AI Studio 取得 Gemini API key，填入 `GEMINI_API_KEY`。分別設定 `GEMINI_PARSER_MODEL` 和 `GEMINI_GENERATOR_MODEL`，可使用相同或不同模型。兩個欄位請填入該 API key 可以使用的模型名稱。既有確認按鈕、啟動恢復和固定提醒模板可在未設定 Gemini 時運作，自然語言入口需啟用 Gemini。

### 環境變數與資料

| 環境變數 | 用途 |
|---|---|
| `DISCORD_BOT_TOKEN` | Bot token |
| `ALLOWED_DISCORD_USER_ID` | 唯一授權帳號的數字 ID |
| `GOOGLE_CALENDAR_ID` | 目標日曆。範例的 `primary` 指授權帳號的主要日曆。測試時填專用測試日曆 ID |
| `GOOGLE_CALENDAR_CREDENTIALS_PATH` | OAuth Desktop app JSON 路徑 |
| `GOOGLE_CALENDAR_TOKEN_PATH` | OAuth token 路徑，需與 credentials 使用不同檔案 |
| `GEMINI_API_KEY` | 啟用自然語言入口的 Gemini API key |
| `GEMINI_PARSER_MODEL` | 意圖解析模型 |
| `GEMINI_GENERATOR_MODEL` | 查詢與提醒措辭模型 |
| `RESPONSE_CONTENT_VALIDATION` | Generator 內容驗證。預設 `false`，設為 `true` 並重啟可恢復引用與內容規則。 |
| `APP_TIMEZONE` | IANA 時區。預設 `Asia/Taipei` |
| `REMINDER_SYNC_TIME` | 每日同步的本地時間，格式 `HH:mm`，預設 `04:00` |
| `REMINDER_SYNC_DAYS` | 自同步當下向未來查詢的日數，預設 `7` |
| `SQLITE_DATABASE_PATH` | SQLite 資料庫路徑，預設 `.data/with-you.sqlite` |

啟動時會由 `node:sqlite` 初始化 `pending_actions`、`reminders`、`persona_preferences` 與既有索引，並保留原有資料。Scheduler 的計時器存於記憶體。請把 credentials、token、SQLite 及其附屬檔案放在 Git 忽略的路徑，並為測試使用獨立資料庫。

```sh
npm start
```

## 使用範例

| 想做的事 | Discord 訊息 |
|---|---|
| 查詢 | 「後天有什麼行程？」或「查 2026-12-31 到 2027-01-02 的行程」 |
| 新增 | 「幫我安排明天下午三點到五點讀 paper」 |
| 選擇空檔 | 「幫我安排明天下午兩小時讀 paper」→「第一個」或「三點半開始」 |
| 調整草稿 | 「改成四點開始」→依提示說明要保留時長或結束時間 |
| 刪除 | 「刪除明天的讀書會」→ 多筆時回覆「第二個」→ 核對摘要後回覆「確認刪除」或按按鈕 |
| 確認與取消 | 「確認新增」或「取消目前操作」，也可使用摘要上的按鈕 |
| 切換 | 另提出新增或刪除請求，依提示選「繼續原操作」或「取消原操作並切換」，再另外確認新操作 |

日期按 Discord 訊息時間與 `APP_TIMEZONE` 解讀。指定日期區間含首末日。一般查詢採日期粒度。新增的暫行窗口為上午 08:00–12:00、下午 12:00–18:00，明確時段衝突時預設在同日 08:00–22:00 尋找空檔。標為忙碌的全天事件也佔用空檔。

### 陪伴模式

在 Bot 可用的伺服器文字頻道輸入 `!persona`，查看目前模式並點選按鈕。也可以直接輸入 `!persona neutral`、`!persona gentle_senior` 或 `!persona affectionate_junior`。偏好跟隨授權帳號，在不同頻道與重啟後共用。切換後，下一次排程回覆和主動提醒會讀取當前設定。

設定操作與儲存契約見 [T12 人格偏好指南](docs/t12_persona_preferences.md)。回覆、提醒及手動驗收見 [T13 正式回覆生成契約](docs/t13_response_contract.md)。

## 測試

```sh
npm run build
npm run typecheck
npm test
npm run test:integration
npm audit
```

`npm test` 包含完整回歸測試及 T10 整合測試。`npm run test:pending`、`npm run test:create-draft`、`npm run test:confirmation`、`npm run test:reminder`、`npm run test:delete` 可分別重跑特定流程。本機測試使用模擬服務和獨立 SQLite。真實服務請依[手動端到端清單](docs/v1_test_report.md#手動端到端驗收)另行驗證。

授權後可用以下唯讀指令核對測試日曆的定時事件。輸出為原始 JSON，適合除錯。

```sh
npm run calendar:list -- 2026-12-14T00:00:00+08:00 2026-12-15T00:00:00+08:00
```

## 限制與排錯

| 情況 | 處理方式 |
|---|---|
| Bot 未回覆 | 確認 Bot 已就緒、位於伺服器的文字頻道、授權帳號正確，且已啟用 Message Content Intent。可先用 `!smoke` |
| Gemini 無法解析 | 確認 API key 與兩個模型名稱可用。行事曆日期不明時，可用包含年份的完整日期重述 |
| Calendar 無法讀寫 | 核對日曆 ID、OAuth 檔案路徑及日曆存取權限。必要時重新授權並重啟 |
| 按鈕已失效 | 使用最新摘要的按鈕，或依最新摘要用文字確認。在 Bot 重啟後，首次文字確認可能先重顯摘要 |
| 寫入結果仍待查證 | 檢查指定日曆及權限，排除設定或網路問題後重啟。Bot 會沿用原事件 ID 查證 |
| 提醒沒有送出 | 檢查事件是否由 Bot 新增、原頻道權限、SQLite 的提醒紀錄及同步範圍。已過期的提醒不補發 |
| SQLite 無法啟動 | 確認資料庫所在目錄可寫。部分 Node.js 22 版本會顯示 SQLite 的實驗性提示 |

V1 支援單一 Bot 程序、授權使用者與日曆。新增限單日定時事件。刪除限單筆非重複定時事件。Calendar 的 FreeBusy 檢查及新增是分開的請求，外部修改仍可能造成時間重疊。外部改期或刪除靠同步與發送前查證發現。Discord 已接受的通知無法撤回，結果不明的發送不補送，整體送達沒有 exactly-once 保證。

[最終實作報告](docs/v1_implementation_report.md) · [整合測試與驗收報告](docs/v1_test_report.md) · [原始實作指南](docs/discord_scheduler_v1_implementation_guide.md)
