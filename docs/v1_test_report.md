# V1 整合測試與驗收報告

## 環境與基準

- Node.js 22.22.2、npm 10.9.7、WSL2 Linux x86_64。使用 Node.js 內建 `node:test`、獨立 SQLite、固定時間或 fake timers。
- Discord、Gemini 與 Google Calendar 均以模擬回應執行。部分測試使用實際 SDK 接上模擬 HTTP，亦有獨立 SQLite 連線、worker 並行測試及關閉資源的流程。
- 初始版本為 `c303626`。初始 `npm run build`、`npm run typecheck` 及 `npm test` 均 PASS，159 項自動測試通過。
- 最終本機執行結果見下表。真實 Discord、Gemini、Google Calendar 與實際送達分開記錄為 NOT RUN。

| 檢查 | 初始結果 | 最終結果 |
|---|---|---|
| `npm run build` | PASS | PASS |
| `npm run typecheck` | PASS | PASS |
| `npm test` | PASS，159 項 | PASS，170 項。新增 11 項 |
| `npm audit --json` | FAIL，2 個高風險相依套件 | PASS，0 個已知漏洞 |
| `git diff --check`、設定及 Git 路徑檢查 | PASS | PASS，未追蹤正式憑證與資料庫 |

## 自動化測試矩陣

| ID | 測試方式與預期 | 實際結果 |
|---|---|---|
| IT-01 | `calendar-query`、`calendar-read`、`calendar-delete`、`system-integration`。驗證今天、明天、後天、明確區間、中文時間片語、跨月跨年、DST、排序、無事件、API 查詢失敗、缺少日期、唯讀插入保留草稿。包含時段的查詢不應被誤當整日 | PASS，跨年與 DST 的 UTC 範圍符合預期，事件依時間排序。模型輸出空日期或截短中文時刻時只追問日期，Calendar 失敗另有錯誤回覆。 |
| IT-02 | `create-event-draft`、`calendar-confirmation`、`reminder`、`system-integration`。以模擬 FreeBusy 和 Calendar 測起訖或持續時間、多輪、偏好窗口、衝突及不足時長、時間歧義、舊版本、拒絕未送達摘要的文字確認。按鈕／文字並行只寫入一次且附來源標記。驗證同一句刪去合法時長後「讀paper」與「讀 paper」都可通過，捏造標題不通過 | PASS，兩種標題空格都通過，捏造標題被拒絕。文字和按鈕並行只有一次 insert，且保存事件來源和原頻道。未送達摘要及早於新版摘要的訊息不寫入。 |
| IT-03 | `calendar-delete`、`system-integration`。驗證預設區間、零／一／多筆、自然語言及按鈕、取消、ETag 競態、不支援的全天／重複／批次、API 失敗及查證。確認只清理指定事件的待發提醒 | PASS，選定且確認後才送出帶 ETag 的 DELETE。舊 ETag、取消及不支援的目標不造成刪除。僅指定事件的待發提醒被取消。 |
| IT-04 | `pending-action`、`create-event-draft`、`calendar-confirmation`、`calendar-delete`、`system-integration`。獨立資料庫連線及競爭只保留一筆 Active，測已結束資料、期限與更新、唯讀插入、雙向切換、回滾、保留草稿、舊按鈕、來源頻道及 `EXECUTING` 保護 | PASS，SQLite 競爭與切換回滾均保留單一 Active。唯讀查詢不更新草稿，切換後須對新摘要另行確認，執行中的操作不可取消。 |
| IT-05 | `reminder`、`system-integration`。用 fake timer 核對 Bot 標記、兩個時點、過期、原頻道、持久化和記憶體 Job、發送不經 Parser、固定模板、並行取得發送權，Discord 失敗不標 `SENT` | PASS，模擬時間按兩個時點發送到原頻道。重複觸發只有一次送出，模型失敗使用模板，Discord 失敗未標記為 SENT。 |
| IT-06 | `pending-action`、`calendar-confirmation`、`calendar-delete`、`reminder`、`system-integration`。以重開 SQLite 或重建 handler 模擬重啟，驗證提醒與 Pending Action 恢復、每日補建、外部改期及刪除、API 失敗、只重試未完成部分。Calendar 不明結果查原 ID，Discord SDK 的不明 5xx 僅送一次 | PASS，重啟還原有效草稿和待發提醒，SENT 歷史不重送。Calendar 部分失敗保留實際結果且查證只用原 ID。模擬 Discord 503 請求數等於一。 |
| IT-07 | `discord-smoke`、`calendar-query`、`calendar-confirmation`、`calendar-delete`、`system-integration`。測授權及 Bot 自身過濾、無效解析輸出不執行、事件標題當成資料、過期及重複確認、憑證遮蔽與模擬服務隔離。關閉時等 Discord 操作、逾時通知及 Scheduler 手上工作完成 | PASS，Bot 自身及未授權帳號觸發零 Parser 或 Calendar 呼叫。Calendar 標題未傳給 Generator。mock 登入失敗釋放 Client，停止收件及掃描時會等待當前工作。 |

### 發現的問題及處理

| ID | 嚴重度 | 問題與修復 |
|---|---|---|
| FIX-01 | P0 | 新增的文字確認可能把早於新版草稿的訊息當成新版授權。新增與刪除使用同一訊息時間驗證。Discord 文字確認及切換另核對最近成功送出的控制項。若摘要尚未送達或程序重啟，會先重顯摘要再等待明確確認 |
| FIX-02 | P1 | Discord SDK 預設會重試部分 5xx 及網路錯誤，原請求已被接受時可能重送。將 Discord REST 重試設定為 0，回歸用真實 SDK 接模擬 503，驗證只有一次請求 |
| FIX-03 | P1 | 關閉可能在文字、互動及逾時通知仍處理時先關閉 SQLite 或 Discord。調整關閉順序，先停止收件與掃描並等待手上的工作。登入失敗也會釋放 Client |
| FIX-04 | P1 | 模型只摘出「明天」時，原文「明天三點」可能被放大成整天查詢。對緊接日期的中文時刻做防截斷驗證。模型輸出唯讀意圖但空日期時會追問日期 |
| FIX-05 | P2 | 候選、查詢、衝突與確認格式不一致，使用者須在部分回覆讀版本。統一為本地中文日期、可讀時間與時長。支援直接回覆候選序號，仍檢查資料庫版本、舊訊息時間及顯式版本 |
| FIX-06 | P1 | `npm audit` 回報 `undici` 與 `ws` 各一個受影響套件。只更新 lockfile 內相容版本。安裝後稽核回報 0 個已知漏洞 |
| DOC-01 | P2 | README 的分階段舊驗收混有唯讀提示、要求輸入版本等過時說法。更新為現行 V1 操作手冊，另記錄實際架構和測試結果 |
| BACKLOG-01 | P3 | 多程序部署、跨系統送達語義、額外診斷介面、更多日期語意留待產品需求明確後評估。其餘限制見實作報告 |

### API 與安全性核對

| 路徑 | 呼叫與安全檢查 |
|---|---|
| Discord 已授權文字 | 一次 Parser，查詢成功可另請 Generator 選開場。每個一般 Gemini 請求 12 秒逾時，符合暫時性錯誤時最多再試一次。草稿、確認、取消及錯誤由固定模板回覆。只有實際需要資料時才讀取 Calendar |
| Discord 按鈕及未授權訊息 | 按鈕走結構化指令及確定性回覆，無 Parser。未授權、本 Bot 或其他 Bot 的輸入在平台入口過濾 |
| 定時提醒 | 原子取得發送權後先查 Calendar，再使用一次、最多三秒的 Gemini 開場請求，設固定模板備援。通知啟用原有 nonce 去重 |
| 範圍同步及不明寫入 | 每日同步不需要 Gemini。Calendar 查詢分頁、重讀與重試有明確目的。結果不明只查原事件識別 |
| 資料邊界 | Parser 收到本輪訊息、時間、時區及有限草稿狀態。Generator 只收到查詢結果類別或提醒類別／剩餘分鐘數。外部標題由程式當成文字排版，寫入受確定性確認限制 |
| 憑證 | 以 Git 追蹤清單及歷史路徑檢查正式環境檔、憑證與 SQLite。環境設定只有範例 `.env.example` 在版控內。預設的 `.env`、`.secrets/`、`.data/` 和 SQLite 附屬檔案受忽略規則保護。一般服務記錄固定錯誤訊息或 Gemini Token 數量。Calendar CLI 的清單輸出含使用者主動查詢的行程資料 |

稽核範圍是 npm 相依套件，並未驗證主機、Node.js runtime 或上游服務的所有漏洞。初始 `undici@6.28.1` 由 Discord REST 使用，公告涉及網路回應處理、TLS 和 WebSocket。此專案未配置自訂憑證辨識 callback，EventSource 和 npm `undici` 的 WebSocket 介面也非 V1 呼叫路徑。仍更新至 `6.29.2`。初始 `ws@8.21.3` 用於 Discord Gateway，也由 Gemini SDK 宣告依賴。受影響情境需可影響對端 WebSocket，與一般 Discord 聊天訊息不同。更新至 `8.23.2`，Gemini SDK、Discord.js 和 Google SDK 的直接版本不變。[undici TLS 公告](https://github.com/advisories/GHSA-2m5v-pch6-74hx) · [undici 回應處理公告](https://github.com/advisories/GHSA-xjj6-f33q-929c) · [ws 公告](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)

## 手動端到端驗收

以下真實服務項目由使用者在測試環境執行，目前全部 **NOT RUN**。使用私人 Discord 測試伺服器、專用 Google 測試日曆及獨立 SQLite 檔。所有新增、外部修改和刪除限本次專門建立的 `[V1 TEST ...]` 事件。

1. 依 [README](../README.md) 完成 Discord Bot 設定、OAuth、Gemini 及 `.env`。核對 `GOOGLE_CALENDAR_ID`、Token 路徑和 `SQLITE_DATABASE_PATH` 都指向測試環境。執行 `npm ci`、`npm run build`、`npm start`。
2. 記下測試日期、時區、兩個 Discord 文字頻道與事件名稱。透過日曆網頁先建不同時段的三筆定時事件、一筆全天事件及一筆重複事件，全部加測試前綴。以下每筆確認前核對名稱及時間。
3. 依表逐項執行。在 Google Calendar 網頁及 SQLite 測試資料庫核對結果。發現與預期不符時記下步驟及時間，保留安全的錯誤代碼。成功則將該項更新為 PASS。
4. 驗收後，只清理這次明確建立的測試事件，還原測試設定。檢查正式日曆和正式 Bot 實例都未被用於此次驗收。

| 手動 ID | 步驟及預期結果 | 實際／狀態 |
|---|---|---|
| E2E-01｜IT-01 | 用授權帳號輸入 `!smoke`，再問今天、明天、後天及指定的跨月或跨年區間。核對原頻道、時區、排序、時間及空結果。缺日期時應追問。另用測試環境的無效日曆 ID 重啟，確認 API 錯誤與空清單有別，再還原 | 未執行／NOT RUN |
| E2E-02｜IT-02 | 用兩筆不同測試名稱分別透過文字與按鈕確認新增。核對確認前日曆無事件，確認後各只有一筆，重按不再寫入。試精確時段、開始加時長、下午偏好及「改成四點開始」的歧義。加專用忙碌測試事件驗證衝突。更換草稿後按舊按鈕 | 未執行／NOT RUN |
| E2E-03｜IT-03 | 刪除請求使用專用測試前綴，核對預設時間與單筆／多筆。先取消一次，再分別用文字及按鈕確認刪除兩筆專用定時事件。別名搜尋未命中時應詢問條件，批次、全天與重複事件不可被刪除。選定第三筆測試事件後在網頁改名或改時，再點舊確認，核對要求重新確認 | 未執行／NOT RUN |
| E2E-04｜IT-04 | 新增草稿待確認時插入查詢，再提出刪除測試事件。各驗證一次繼續原操作和取消並切換，確認可沿用資料、切換後需另行確認。從另一文字頻道試操作，等待五分鐘再觸發舊按鈕。保留一筆有效草稿重啟，先文字確認會重顯摘要，再重新確認 | 未執行／NOT RUN |
| E2E-05｜IT-05 | 用 Bot 新增開始距今 15 分鐘以上的測試事件，核對 Calendar 的起訖、原頻道及兩則提醒。保持 Bot 執行，不發其他訊息。用手動建立的控制事件比對。另建開始距今約五分鐘的測試事件，核對只送開始提醒 | 未執行／NOT RUN |
| E2E-06｜IT-06 | 新增兩筆不同時間的測試事件並在第一則通知前重啟，核對尚未到期的提醒仍送達、`SENT` 不重送。其中一筆在第一次提醒後刪除，核對第二次不送、控制事件不受影響。外部改期另一測試事件，重啟或等待調整後的每日同步時間，核對只在新時間提醒。故障、重試、Calendar 結果不明與 Discord 不明傳輸已有可重現的模擬測試 | 未執行／NOT RUN |
| E2E-07｜IT-07 | 用另一帳號發查詢及操作按鈕，應無回覆或寫入。核對 Bot 自己的回覆不觸發下一輪。在測試日曆建立含 Markdown 及指令樣式名稱的專用測試事件，查詢時只是顯示名稱。用 Ctrl+C 結束 Bot，再重啟確認可重新開啟同一測試資料庫 | 未執行／NOT RUN |

[實作報告](v1_implementation_report.md) · [README](../README.md)
