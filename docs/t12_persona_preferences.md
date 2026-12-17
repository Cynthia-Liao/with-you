# T12 人格選擇與偏好持久化

## 定義與入口

[definitions.ts](../src/persona/definitions.ts) 定義 Persona ID、顯示名稱、簡短特色和預設值。T11 的 Prompt 模組沿用同一組 ID，原有 v0.1 Prompt 照原文組裝。Discord 授權維持單一 `ALLOWED_DISCORD_USER_ID` 與一般伺服器文字頻道，Bot 帳號與私訊不受理。

- `!persona` 顯示目前模式、三種特色與三個按鈕。目前模式同時以文字與藍色按鈕標示。
- `!persona neutral`、`!persona gentle_senior`、`!persona affectionate_junior` 直接儲存設定。選單按鈕在儲存後也回覆相同確認文字。
- `!persona` 字首的無效用法由設定入口回覆。按鈕只接受建立選單的授權帳號，選單不含 Calendar 操作識別或版本。

```mermaid
flowchart LR
  D["Discord 訊息或按鈕"] --> A["帳號與頻道授權"]
  A --> M["人格指令或選單按鈕"]
  M --> S["Persona Preference Service"]
  S --> R["Persona Preference Repository"]
  R --> DB[("SQLite persona_preferences")]
  S --> N["固定設定回覆"]
```

Bot 啟動時使用同一個 SQLite 連線建立 [Persona Preference Repository](../src/storage/persona-preference-repository.ts) 和 [Persona Preference Service](../src/persona/preference-service.ts)。兩個 Discord listener 在通過授權後辨識設定入口。文字指令在自然語言處理前回覆，按鈕驗證選單使用者後延遲確認、儲存並送出結果。此路徑只讀寫人格偏好，現行排程、草稿及提醒仍由 V1 流程處理。

## SQLite 與服務契約

```sql
CREATE TABLE IF NOT EXISTS persona_preferences (
  user_id TEXT PRIMARY KEY NOT NULL,
  persona_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
```

沿用既有建表交易，舊版資料庫下次開啟時會新增表。每位使用者只有一列。首次讀取回傳 `neutral` 且不插入資料。第一次明確選擇或切換至不同模式時以參數化 UPSERT 寫入，`updated_at` 為 UTC ISO 8601。重複選擇已儲存的模式保留原時間戳。

Service 和 Repository 的寫入入口都以同一組 Persona ID 驗證。SQLite 欄位存文字，讓舊版本或外部留下的不支援值可被辨識。查到這類值時會記錄警告、回傳預設值且保留該列。讀寫失敗由 Service 回報 `PersonaPreferenceStorageError`，Discord 顯示讀取或儲存失敗。

T13 可在回覆生成或實際發送提醒時，以已驗證的使用者 ID 呼叫 `getCurrentPersonaId(userId): PersonaId`。需要預設值時可用 `getDefaultPersonaId(): PersonaId`。服務也提供 `listOptions()`、`isValidPersonaId(value)` 及 `setPersona(userId, value)`。T12 的排程回覆及提醒維持原有語氣。

## 手動驗收

真實 Discord 驗收狀態為 **NOT RUN**。使用私人測試伺服器、兩個 Bot 可讀寫的一般文字頻道，以及獨立的 `SQLITE_DATABASE_PATH`。若要同時測草稿流程，使用專用測試日曆。

1. 啟動 Bot。以授權帳號在第一個頻道送出 `!persona`，確認看到「標準管家」、三項特色和三個按鈕，且標準管家顯示為目前模式。
2. 點「溫柔哥哥」，核對成功回覆。到第二個頻道送出 `!persona`，確認目前模式相同。
3. 輸入 `!persona affectionate_junior` 兩次，再輸入 `!persona unknown` 和 `!persona neutral extra`。無效用法應回覆可用模式提示，偏好仍為撒嬌小狗。重啟時使用同一測試 SQLite 路徑，確認偏好仍在。
4. 以第二個 Discord 帳號試送 `!persona`、切換指令及點擊第一個帳號的選單。用授權帳號再讀取偏好，確認未受影響。
5. 如測試環境已接 Calendar，建立一筆待確認草稿。期限內切換人格，再用原摘要確認或取消。人格設定應保留原草稿與原確認條件。

已送出的選單顯示建立當下的模式。需要查看最新狀態時可再送 `!persona`。若 SQLite 儲存成功後 Discord 回覆未送達，重新開啟選單即可查到已儲存的設定。
