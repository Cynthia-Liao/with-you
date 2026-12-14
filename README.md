# with-you

## T01 Discord smoke test

在私人測試伺服器的一般文字頻道中，授權帳號輸入完全相符的 `!smoke`，Bot 會在原頻道發送 `Discord smoke test OK`。

### Discord 端設定

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 建立測試 Application。在 **Bot** 頁面取得 Bot token，並在 **Privileged Gateway Intents** 開啟 **Message Content Intent**。程式會請求 `Guilds`、`GuildMessages` 和 `MessageContent` 三個 intents。[Gateway intents 文件](https://docs.discord.com/developers/events/gateway#gateway-intents)
2. 在 **Installation** 啟用 **Guild Install**，設定 `bot` scope 與 **View Channel**、**Send Messages** 權限。用安裝連結將 Bot 加入私人測試伺服器，並確認測試頻道的權限覆寫允許 Bot 查看與發送訊息。[安裝指南](https://docs.discord.com/developers/quick-start/getting-started#step-1-creating-an-app) · [伺服器與頻道權限文件](https://docs.discord.com/developers/topics/permissions)
3. 在 Discord 用戶端的 **使用者設定 → 進階** 開啟 **開發者模式**，對要授權的人類帳號按右鍵並選擇 **複製使用者 ID**。

### 安裝與啟動

使用 Node.js 22.21.0 以上版本與 npm。在專案根目錄執行：

```sh
npm ci
cp .env.example .env
```

在本機編輯 `.env`，將 `DISCORD_BOT_TOKEN` 和 `ALLOWED_DISCORD_USER_ID` 的 placeholder 分別換成 Bot token 和授權帳號的使用者 ID。請只在本機保存 Token。`npm start` 會讀取 `.env`，已設定的環境變數優先。[Node.js 環境變數載入文件](https://nodejs.org/api/cli.html#--env-file-if-existsfile)

```sh
npm run build
npm start
```

終端顯示 `Discord bot is ready.` 後，在伺服器的一般文字頻道進行以下驗收：

1. 用授權帳號送出 `!smoke`，確認 Bot 在同一頻道發送一則 `Discord smoke test OK`。
2. 請另一個帳號在同一頻道送出 `!smoke`，確認 Bot 沒有回覆。
3. 用授權帳號送出其他文字，確認 Bot 沒有回覆。

### 本地驗證

```sh
npm run typecheck
npm run build
npm test
```

`npm test` 會先編譯，再用模擬訊息及頻道發送函式驗證回覆、授權過濾與觸發條件。這些測試可離線執行，登入與伺服器權限請依上述步驟驗收。

## T02 Google Calendar 唯讀查詢

### Google Cloud 與本機設定

1. 在 Google Cloud 選擇專案並啟用 **Google Calendar API**。在 **Google Auth Platform** 設定 OAuth 同意畫面，並依 T06 節在 **Data Access** 加入事件與忙碌查詢權限。若 Audience 為 **External** 且發布狀態為 **Testing**，把要授權的 Google 帳號加入 **Test users**。[Google Calendar Node.js 快速入門](https://developers.google.com/workspace/calendar/api/quickstart/nodejs)
2. 建立 **Desktop app** 類型的 OAuth Client ID，下載 JSON 並存到 `.secrets/google-calendar/credentials.json`。若使用其他路徑，請將憑證與 Token 放在專案之外或 Git 已忽略的目錄。[Google 桌面應用程式 OAuth 指南](https://developers.google.com/identity/protocols/oauth2/native-app)
3. 參考 `.env.example`，在本機 `.env` 加入下列設定。已有 `.env` 時，直接加入 Google 的設定即可。

| 環境變數 | 用途 |
|---|---|
| `GOOGLE_CALENDAR_ID` | `primary` 代表授權帳號的主要日曆。其他日曆可在 Google Calendar 的 **設定 → 整合日曆** 查看 Calendar ID，並確認該帳號有查看行程詳細資料的權限。 |
| `GOOGLE_CALENDAR_CREDENTIALS_PATH` | 下載的 Desktop app OAuth JSON 路徑 |
| `GOOGLE_CALENDAR_TOKEN_PATH` | 本機 Token JSON 路徑。授權成功後建立，更新 Access Token 時寫回。 |

相對路徑以專案根目錄為基準。每個 Token 檔對應一個授權帳號，請在需要使用該帳號時選擇相同的檔案。CLI 查詢結果包含行程內容，請依需要保管輸出。

### 首次授權與查詢

```sh
npm ci
npm run build
npm run calendar:authorize
```

用可連到 CLI 所在主機的瀏覽器開啟終端顯示的 `http://127.0.0.1:<port>`。在 Google 選擇指定帳號並依 T06 節同意事件與忙碌查詢權限。授權流程使用短暫的 loopback callback、PKCE 與 state 驗證。終端顯示 `Google Calendar authorization saved.` 即完成。Google SDK 會在 Access Token 到期時使用已儲存的 Refresh Token 更新，程式會保留可用的 Refresh Token 並寫回更新後的資料。若 Refresh Token 失效，重新執行授權指令。Google 對 External / Testing 的 Calendar 授權所發出的 Refresh Token 會在 7 天後過期。[Google OAuth Token 到期說明](https://developers.google.com/identity/protocols/oauth2#expiration)

```sh
npm run calendar:list -- 2026-12-14T00:00:00+08:00 2026-12-15T00:00:00+08:00
```

使用帶有 `Z` 或 UTC offset 的完整時間戳，可附最多三位小數秒。請將例子的日期換成測試日曆中有定時行程的區間，再查一次預期沒有定時行程的區間。成功結果輸出 JSON，沒有符合事件時輸出 `[]`。結果包含與區間重疊、具有明確起訖時間的行程，按開始時間排序，時間輸出統一為 UTC。重複事件由 Google 展開為區間內的實例。回傳的 `calendarId` 使用設定值，無標題事件的 `title` 為空字串。API、授權或區間錯誤會顯示錯誤類別並以非零狀態結束。[Google Calendar 查詢參數](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)

上述 CLI 可獨立執行。使用 `npm run typecheck`、`npm run build` 和 `npm test` 驗證本地實作。測試以模擬 API 回應驗證分頁、排序、資料轉換、空結果、無效區間、錯誤與 Token 更新。

## T03 Discord 自然語言查詢

完成 T01 Discord 設定與 T02 Google Calendar 授權後，在本機 `.env` 新增以下設定。未填 Gemini API key 或仍使用範例 placeholder 時，可以繼續執行 `!smoke`。

| 環境變數 | 設定 |
|---|---|
| `GEMINI_API_KEY` | Gemini API key。請保存在本機。 |
| `GEMINI_PARSER_MODEL` | 支援結構化輸出的解析模型，例如 `gemini-3.5-flash-lite`。 |
| `GEMINI_GENERATOR_MODEL` | 支援結構化輸出的回覆模型，例如 `gemini-3.5-flash-lite`。 |
| `APP_TIMEZONE` | 查詢及顯示用時區，預設 `Asia/Taipei`。 |

[Gemini API key 指南](https://ai.google.dev/gemini-api/docs/api-key) · [Gemini 結構化輸出文件](https://ai.google.dev/gemini-api/docs/structured-output)

### 真實端到端驗收

1. 在測試日曆建立有起訖時間的數筆行程，另準備一段沒有定時行程的區間。用 T02 的 `calendar:list` 或 Google Calendar 核對測試資料。
2. 在專案根目錄執行 `npm ci`、`npm run build`、`npm start`。等終端顯示 `Discord bot is ready.`，在私人伺服器的一般文字頻道測試。
3. 用授權帳號分別發送「今天有什麼行程？」、「哥哥，明天有什麼事情要做？」與「幫我看看下週一到下週三的安排」。核對查詢日期、起訖時間、排序及原頻道回覆。再查詢預期為空的區間，確認回覆沒有定時行程。
4. 發送「幫我看看行事曆」，應詢問日期。下一次發訊息時請提供完整查詢。發送新增或刪除請求，應收到唯讀功能的提示。用另一個帳號發送查詢，應無回覆。
5. 以完整日期查一次跨月或跨年的區間。若要驗證 Calendar 失敗路徑，可暫用無法讀取的測試 Calendar ID 並重啟，確認回覆查詢失敗。測後還原設定並重啟。

日期按 Discord 訊息時間與設定時區解讀。支援今天、明天、後天、昨天、上／本／這／下週的指定星期，以及包含年份的完整日期和兩端明確的日期區間。週從星期一開始，日期區間含首末日。小時或時段查詢、缺少年份的日期及無法確定的片語會要求補充完整日期。Google Calendar 的定時行程依實際起訖及時區顯示；服務用原有的區間重疊規則查詢。

Gemini 解析階段收到單筆訊息、時間與時區。回覆階段只收到結果是空或有行程，由模型選擇符合結果的開場句，程式再排版日期及全部行程。Gemini 輸出無效或生成失敗時，程式用固定開場句呈現相同行程。用量資訊可用時，終端只記錄 Token 計數。

執行 `npm run typecheck`、`npm run build` 和 `npm test` 可用固定時間及模擬依賴驗證 T01–T03。上述真實服務的驗收需另行執行。

## T04 Pending Action 與 SQLite

Bot 使用 Node.js 內建的 `node:sqlite`。啟動時會建立 SQLite 資料庫與資料表，預設位置是專案根目錄下的 `.data/with-you.sqlite`。可以在本機 `.env` 用 `SQLITE_DATABASE_PATH` 指定其他位置。請使用專案外或 Git 已忽略的路徑保存資料庫與 SQLite 附屬檔案。Node.js 22.22.2 執行時會顯示 SQLite 的實驗性警告。[Node.js SQLite 文件](https://nodejs.org/api/sqlite.html)

Pending Action 自 `COLLECTING` 開始，等待期限為五分鐘。有效的草稿補充或等待狀態轉換會遞增版本並重新計時。Workflow 更新時會核對操作 ID、使用者、來源頻道與版本。每位使用者的進行中操作受 SQLite 唯一索引約束，操作終止後原紀錄會保留。測試可直接呼叫 Workflow 的建立、更新、取消及執行狀態方法。

Discord 就緒後會立即掃描已逾時的等待中操作，執行期間每秒檢查一次。尚未逾時的操作沿用資料庫中的原期限。已逾時的操作先保存為 `EXPIRED`，再嘗試通知原頻道。通知失敗時會記錄錯誤，保留終止資料。`EXECUTING` 仍佔用該使用者的操作名額，重啟或經過五分鐘都不會觸發重跑或逾時。

同一使用者在原頻道的有效操作，會以 `actionType` 與 `status` 提供給 Parser。操作草稿、候選行程、識別碼與歷史資料留在本機。自然語言查詢仍沿用 T03 流程，查詢時不會更新草稿或重設等待期限。

```sh
npm run test:pending
npm run typecheck
npm test
```

測試會使用臨時 SQLite 檔案，模擬時間及 Discord 發送。可驗證資料還原、同一使用者的並行建立限制、版本檢查、五分鐘邊界、重啟恢復與終止紀錄。

## T05 新增行程草稿與空檔搜尋

沿用 T01–T04 的 Discord、Gemini、Google Calendar 與 SQLite 設定。忙碌時間查詢使用 FreeBusy，會納入指定日曆中標示為忙碌的手動行程與全天事件。[Google Calendar FreeBusy 文件](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query)

### 真實服務驗收

1. 在測試日曆中準備可辨認的定時行程及一筆標示為「忙碌」的全天事件。用 T02 的 `calendar:list` 或 Calendar 網頁記下初始狀態。執行 `npm ci`、`npm run build`、`npm start`，等 Bot 在私人 Discord 伺服器就緒。
2. 用授權帳號發送「幫我安排明天下午兩小時讀 paper」。確認候選符合 Calendar 的忙碌時間。可在候選內說「三點半開始」，或回覆「第 1 個，版本 N」，用清單上的版本代入 `N`。
3. 輸入「取消」清除目前的進行中操作，再用測試日的完整日期發送明確時段，例如「幫我安排 2026-12-15 15:00 到 17:00 讀 paper」。收到摘要後說「改成四點開始」，應詢問維持原時長或原結束時間。此時插入一般行事曆查詢，再回答原問題，確認草稿仍在且摘要更新。
4. 取消草稿並重做第 2 步。收到候選清單後，手動建立一筆與欲選時段重疊的忙碌行程，再透過 Discord 選擇該時段。確認 Bot 重查完整期間並更新候選。另試選擇不能容納完整時長的開始時間，以及查詢忙碌全天事件所覆蓋的日期。
5. 選一段合法空檔取得新版摘要，在待確認時查詢測試日曆，核對測試資料。要繼續執行真正的新增，請使用下一節的測試日曆流程。也可以用「取消」結束草稿，或等五分鐘測試逾時。

### 暫行時間與版本政策

- 依 `APP_TIMEZONE` 解析單日行程。上午為 08:00–12:00，下午為 12:00–18:00。精確時段衝突時優先使用指定的搜尋範圍，否則用同日 08:00–22:00。預設窗口集中在 `src/calendar/scheduling-policy.ts`。只有日期或日期與時長時會詢問時段。
- 顯示每段足以容納活動的連續空檔。選擇序號及版本會從該空檔起點開始。直接提供開始時間時，程式會驗證整段活動能放入目前候選，再查一次 FreeBusy。
- 更新草稿時，以當輪讀到的版本比對持久化資料。影響排程的補充會清除舊候選，重新檢查後顯示新版摘要。獨立新增或刪除請求可以等現有草稿處理或取消後再提出。
- `npm run test:create-draft` 使用固定時間、臨時 SQLite 和模擬 Gemini／Calendar，`npm test` 也會執行此測試。

## T06 確認與寫入 Calendar

### 首次授權及重新授權

在 Google Auth Platform 的 **Data Access** 加入兩個 scope，並確認指定 Google 帳號可在 `GOOGLE_CALENDAR_ID` 指定的日曆建立事件。新版 CLI 請求下列權限。[Google Calendar OAuth scopes](https://developers.google.com/workspace/calendar/api/auth)

- `https://www.googleapis.com/auth/calendar.events` 供查詢、取得與新增事件。
- `https://www.googleapis.com/auth/calendar.events.freebusy` 供指定日曆的忙碌時間查詢。

```sh
npm ci
npm run build
npm run calendar:authorize
```

首次或從 T01–T05 升級時都使用同一條授權指令。在瀏覽器選擇帳號並同意兩項權限，CLI 會更新 `GOOGLE_CALENDAR_TOKEN_PATH` 指定的檔案。授權成功後重新啟動 Bot。舊版 `calendar.readonly` Token 可繼續唯讀查詢，確認寫入時會顯示重新授權提示。若先前已因權限不足而標記失敗，完成授權後請重新提出新增需求。以既有測試帳號或日曆驗收時，請核對 `GOOGLE_CALENDAR_ID`。

### 真實端到端驗收會建立 Calendar 事件

在專用測試日曆及私人 Discord 頻道執行。保留同一帳號、日曆及 SQLite 檔案以便查證。先完成上述授權，設定 Gemini 和 Discord，再執行 `npm start`。

1. 指定測試日曆的一段空檔，使用容易辨識的名稱，例如 `[T06 TEST 2026-12-15 A] 讀 paper`。先用網頁或 `npm run calendar:list -- <start> <end>` 核對時段，再在 Discord 建立草稿。確認摘要有可讀的日期時間與兩個按鈕。
2. 點「確認新增」後核對日曆有且只有一筆事件，再點同一按鈕驗證重複操作。使用另一段時間與不同名稱（例如尾碼 `B`）建立草稿，輸入「就這個吧」或「幫我記到行事曆」，再次核對。自然語言確認需單獨明確表達，可附上摘要版本，草稿修改應在另一輪提出。
3. 用尾碼 `C` 建立草稿再點「取消操作」，確認日曆沒有該測試事件。另可在草稿摘要出現後手動加入一筆重疊的忙碌事件，再按原按鈕，核對 Bot 顯示衝突及候選，直到在新版摘要確認才會有寫入。
4. 驗收後在 Google Calendar 網頁手動刪除以 `[T06 TEST ...]` 開頭的測試事件與手動建立的衝突事件。

### 確認、恢復及本地測試

確認按鈕含操作 ID、版本與動作。自然語言確認使用解析前讀到的草稿版本。兩種入口共用最終衝突檢查與 SQLite 版本比對。取得執行權時保存由操作 UUID 產生的 Google Event ID，再記錄請求即將送出，最後才呼叫 Google。完成後進入 `COMPLETED` 並保存實際 ID。

結果不明時，Bot 用原 ID 查證日曆、名稱、起訖時間及來源標記。重啟時會查證 `EXECUTING` 操作。已確認從未發出請求的操作會標記為失敗。已發出請求但查不到事件、查詢失敗或內容不符時，操作會繼續保留為待查證，不以新的 ID 補送。可在排除權限或設定問題後重啟以再次查證。

最後一次 FreeBusy 查詢與 Google 寫入是分開的 API 呼叫。兩次呼叫之間若有其他程式或使用者修改日曆，仍可能造成重疊。

```sh
npm run test:confirmation
npm run typecheck
npm test
```

本地測試使用模擬 Discord、Gemini 和 Google Calendar，以及獨立 SQLite。以上實機驗收需要另行執行。

## T07 主動提醒

沿用 T06 的 Google Calendar 授權、`APP_TIMEZONE`、Gemini 模型與 `SQLITE_DATABASE_PATH`。Bot 需在來源 Discord 文字頻道具備 **View Channel** 與 **Send Messages**。透過自然語言或按鈕確認新增成功後，Bot 會在同一頻道於開始前十分鐘及開始當下發送提醒。若確認時已錯過其中一個提醒時間，只註冊仍有效的提醒。

### 真實端到端驗收會建立 Calendar 事件並發送 Discord 訊息

1. 使用私人 Discord 頻道及專用測試日曆。完成 T06 授權，確認 Gemini 環境變數已設定，執行 `npm run build` 和 `npm start`。
2. 用授權帳號指定一段開始時間距現在 12–15 分鐘的單日空檔，請 Bot 建立以 `[T07 TEST A]` 為前綴的行程。按「確認新增」後確認日曆恰有一筆事件，且回覆顯示已安排兩次提醒。
3. 保持 Bot 執行，不發送其他訊息。確認兩則提醒各出現一次，均在建立事件的頻道，文字中的名稱與開始時間正確。
4. 重做一次並以「就這個吧」確認。這次用 `[T07 TEST B]`，將事件設在距現在約五分鐘的不重疊時段，應只有開始提醒。另可先建立一筆測試事件，再於第一次提醒前在 Google Calendar 網頁刪除或改其開始時間，確認沒有收到舊時間的提醒。
5. 驗收後在 Google Calendar 網頁手動清理 `[T07 TEST ...]` 事件。可用 SQLite 檢視器開啟測試資料庫，查看 `reminders` 表的 `status`、`sent_at` 和 `error_code`。

### 送達與執行限制

- 提醒註冊時先寫 SQLite。唯一鍵為日曆 ID、事件 ID、UTC 正規化開始時間及類型。排程 timer 存在 Bot 記憶體，關閉時會取消等待中的 timer。
- 同一筆提醒須先以 SQLite 原子更新從 `PENDING` 取得 `SENDING`，再查證 Google Calendar 的事件、來源與時間。timer 最多容許 60 秒的執行延遲。Gemini 只有一次、三秒的請求額度。行程名稱與開始時間由程式填入，模型失敗時仍使用固定模板。
- Discord 回應成功才寫入 `SENT` 和 `sent_at`。發送結果不明會保留錯誤碼，不由應用程式補送。Discord 的短期 nonce 去重可降低傳輸重複風險。若 Discord 成功後、本地寫入前程序中斷，紀錄可能留在 `SENDING`，跨系統送達沒有 exactly-once 保證。[Discord Create Message](https://docs.discord.com/developers/resources/message#create-message)
- Calendar 已寫入而提醒註冊不完整時，操作標記為 `PARTIALLY_COMPLETED`，保存事件 ID 及每筆提醒的註冊結果。啟動恢復與外部行程變更的行為見 T08。

```sh
npm run test:reminder
npm run typecheck
npm test
```

本地測試使用假時鐘、獨立 SQLite 及模擬的 Discord、Gemini 和 Calendar。

## T08 提醒同步與恢復

Bot 在 Discord 就緒後查證 T06 留下的 `EXECUTING` 操作，確認事件已寫入時直接同步該事件的提醒。啟動時也會同步日曆，之後依 `APP_TIMEZONE` 每天同步一次。設定集中在 `src/reminder/sync-policy.ts`。

| 環境變數 | 預設 | 用途 |
| --- | --- | --- |
| `REMINDER_SYNC_TIME` | `04:00` | 每日同步的本地時間，格式為 24 小時制 `HH:mm` |
| `REMINDER_SYNC_DAYS` | `7` | 自同步當下起向未來查詢的本地日數，使用正整數 |

同步等所有 Calendar 分頁成功後才依事件資訊更動排程。清單外的待處理事件以原 ID 查證，所以移出範圍的有效事件仍可保留或重建排程。事件刪除、失去有效標記或改期時，取消舊的未發送提醒，保留已發送歷史。改期會為新開始時間重建仍有效的提醒。發送前會再次查詢 Google Calendar，以最新名稱及 private extended properties 的 `channelId` 為準。[Google Calendar 分頁](https://developers.google.com/workspace/calendar/api/guides/pagination)

SQLite 中尚未到期的 `PENDING` 有效紀錄會重新註冊缺少的記憶體 timer。已錯過且沒有有效 timer 的紀錄會標成 `CANCELLED`／`MISSED_DEADLINE`。執行中的 timer 仍保留 T07 的 60 秒容許延遲。若 Calendar 查詢失敗，保持仍有效的提醒，暫時性啟動錯誤在 30 秒後重試一次。Calendar 寫入後遇到暫時性註冊錯誤時，只重試該筆提醒一次。當時的部分成功結果保留供追查，後續同步可補建提醒。

已知送達及結果不明的紀錄都不補送。保留 `SENDING` 可避免在 Discord 已收件、本地尚未寫入時重複通知，代價是未送達的提醒也可能漏發。若外部改期早於下一次同步或舊提醒的發送前查證，可能無法在新時間準時提醒。超出同步範圍的新事件仍由 Bot 即時註冊。若沒有留下待處理紀錄，需等事件進入同步範圍才會由批次同步發現。

### 真實 Discord 與 Google Calendar 驗收

1. 使用私人 Discord 頻道、專用測試日曆與獨立的 `SQLITE_DATABASE_PATH`，沿用 T06 授權。執行 `npm run build`、`npm start`。透過 Bot 確認新增距現在至少 15 分鐘的 `[T08 TEST A]`。確認此步會建立 Calendar 事件並在原頻道發送提醒。
2. 在第一次提醒前關閉並重啟 Bot，確認兩個提醒各只發一次。另建 `[T08 TEST B]`，讓 Bot 在開始前十分鐘的提醒時間離線，於開始前重啟。核對只發開始提醒，SQLite 中已錯過的提醒是 `CANCELLED`／`MISSED_DEADLINE`。
3. 在 Google Calendar 網頁修改另一筆測試事件的名稱及開始時間，重啟 Bot 或等下一次同步。可在測試環境將 `REMINDER_SYNC_TIME` 設為幾分鐘後，以便觀察每日同步。核對舊時間沒有提醒，新時間用更新後的名稱發送。再手動刪除另一筆測試事件，核對沒有舊提醒。手動建立且沒有 Bot 標記的事件也應無提醒。
4. 測完手動清理 `[T08 TEST ...]` 事件並恢復同步設定。自動化測試使用 `npm run test:reminder`、`npm run typecheck` 與 `npm test`。

## T09 刪除行程與切換操作

透過自然語言指定單筆有明確起訖時間的非重複行程。Bot 會列出候選或顯示確認摘要，取得確認後才會寫入 Google Calendar。沒有指定日期時，使用 `APP_TIMEZONE` 的今天午夜至第八天午夜，涵蓋今天和未來七個完整日曆日。指定日期與時段優先，相同關鍵字可透過候選編號、名稱或時間選擇。只要發現事件版本變更，就需確認最新摘要。Google Calendar 以 ETag 的 `If-Match` 條件限制刪除。[Google Calendar 版本驗證](https://developers.google.com/workspace/calendar/api/guides/version-resources)

### 真實服務端到端測試步驟

1. 使用私人 Discord 測試伺服器與專用測試日曆。依 T03 與 T06 準備 Gemini、Discord 及 Google OAuth 事件寫入權限。確認 `GOOGLE_CALENDAR_ID` 指向測試日曆，`SQLITE_DATABASE_PATH` 是獨立測試檔。執行 `npm run build`、必要時執行 `npm run calendar:authorize`，再執行 `npm start`。等 Bot 就緒後用授權帳號輸入 `!smoke`，確認同頻道回覆。
2. **先專門建立測試事件。** 在測試日曆手動新增明天不同時段的 `[T09 TEST A] Paper`、`[T09 TEST B] Paper`。另建第八天的 `[T09 TEST C] Paper`，以及測試用全天與週期事件。用 Google Calendar 網頁或 `npm run calendar:list -- <start> <end>` 核對事件名稱、時區與起訖。
3. 在 Discord 詢問「刪除 T09 TEST」，驗證預設範圍內只出現符合支援條件的事件，排序與 Google Calendar 一致，並且 Calendar 尚未變更。回覆「第二個」後核對最新摘要，只在確定顯示專門建立的測試事件時送出「確認刪除」。到 Calendar 確認只有 B 消失。再試一個不存在的唯一關鍵字，核對回覆列出搜尋範圍並請求其他條件。指定 C 的確切日期，確認它可以被找到。
4. 對仍存在的測試事件開啟刪除確認後，先按「取消操作」，確認日曆沒有變更。重開確認，在 Google Calendar 網頁修改該測試事件名稱或時間，再按舊摘要的「確認刪除」。核對 Bot 顯示最新摘要、舊按鈕不能執行、事件仍存在。只在新摘要顯示該測試事件時點「確認刪除」。另可於確認前手動移除一筆測試事件，確認 Bot 回覆已不存在。等待五分鐘的另一組按鈕應失效。可從另一個帳號或頻道驗證操作不被執行。
5. 用 Bot 在測試日曆建立開始時間距現在至少 15 分鐘的 `[T09 TEST REMINDER]`，另建一筆不同時段的 `[T09 TEST CONTROL]`。等前者的開始前十分鐘提醒已送出，再確認刪除前者。驗證開始當下未收到該事件提醒，控制事件的提醒仍照常送達。使用 SQLite 檢視器核對前者的已發送紀錄為 `SENT`，待發紀錄為 `CANCELLED`。手動建立的測試事件沒有提醒，刪除時仍應完整成功。
6. 先開啟一筆測試新增草稿，再問「明天有什麼行程？」並確認草稿仍可繼續。接著提出刪除仍存在的測試事件，測試「繼續原操作」和「取消原操作並切換」兩個選項。切換後核對原草稿的按鈕失效、新請求不需重打、新操作仍另外詢問確認。也可從一筆待確認的刪除操作切換至新增。以 SQLite 檢視器核對該使用者最多一筆 `finished_at IS NULL` 紀錄。
7. 只清理本次專門建立的 `[T09 TEST ...]` 事件。網路中斷、條件式刪除回應與重啟查證的可重現情境由自動測試模擬，使用 `npm run test:delete` 執行。使用 `npm test` 驗證整套功能。

刪除結果不明時，啟動恢復只查原 Calendar ID 與 Event ID。已查證不存在時清理提醒，仍有原版本且無法判定結果時保留 `EXECUTING`，也會維持該使用者唯一的 Active Action。已確認刪除而提醒清理不完整時，T08 的啟動與每日同步會再次校正。已經提交給 Discord 的通知仍可能送達。
