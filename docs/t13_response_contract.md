# T13 正式回覆生成契約

## 責任分工

Workflow 的 `ResponseContext` 仍是業務結果的來源。Generator 將它投影成下列資料，每則合格的回覆用一次 JSON 生成。

| 部分 | 內容 |
| --- | --- |
| Verified Facts | `verifiedState` 是查證的狀態描述。`references` 是由程式格式化和代入的日期、時間、事件標題、精確清單、不可改寫的已執行結果或提醒狀態。模型只能看見引用的描述，行程原始標題和識別碼留在程式端。 |
| Communicative Intent | `communicativeIntent` 指定這輪應回答、追問或說明的事項。缺欄位的名稱作為語意提示，使用者不用逐字看到。 |
| Allowed Next Actions | `allowedNextActions` 提供 Workflow 已經允許的補資料、選擇、確認或重試方式。按鈕、可執行操作及權限由程式決定。 |
| Natural Expression | 模型用目前人格決定語序、問句與對話節奏。可以自然地說「沒有」「確認」等符合情境的詞。稱呼可省略。 |

模型輸出只接受 `response` 字串。必要引用均須出現一次。Generator 不傳 fallback 給模型，也不把 fallback 變成引用。候選清單、詳細查詢與重要結果中的必要精確片段可以由程式呈現。一般簡短查詢可保留名稱和開始時間的摘要。

空查詢的日期用引用，缺乏行程的意思由模型說明。空檔只提供時長、候選、查詢範圍或衝突等已知資料，如何邀請選擇交由模型措辭。新增和刪除確認保留事件名稱、日期及起訖，詢問是否執行的句子可以自由組織。取消草稿、查詢或寫入失敗使用對應狀態的語意規則。已執行的新增、刪除或已查證不存在等結果保留必要的確定性文字。

## 驗證、固定路徑與呼叫數

- 保留 JSON 形狀、精確引用、輸出安全字元及額外日期時間的檢查。操作用詞按情境驗證。待確認時必須提出相應的確認問題，不能宣稱完成或代替使用者確認。候選與空檔須報告允許的選擇，不能宣稱已預約。
- 本地規則可拒絕已知矛盾與越界用語，自由文字語意無法靠規則窮盡。超出檢核、JSON 無效或請求失敗時使用既有確定性 fallback。已知事實、原按鈕和權限完整保留。
- 日常的無效新增時段或無效刪除候選現在各有一次 Generator 請求。已失效的確認、版本過期、執行中狀態、授權或人格指令保留確定性回覆。涉及操作切換及接續結果的複合 `switch_result` 直接呈現原本的確定性結果，避免混寫兩個操作狀態。
- 正常文字請求最多一次 Parser 與一次 Generator。按鈕請求無 Parser，生成視業務結果決定。提醒只使用一次 Generator，原三秒逾時維持。所有 Generator 請求零重試。Parser 的既有暫時性傳輸錯誤重試維持原樣。無第二次改寫、驗證模型或評分請求。
- T11 Shared Core、Persona Prompt v0.1 和模型沿用原設定。Parser 的意圖及業務規則、Calendar 和 SQLite 寫入、Pending Action、Scheduler 與授權都由既有程式負責。

## 合成比較與回歸

下列指令可擷取三種人格在同一情境的 Mock 原始輸出、驗證結果、fallback 原因、最終文字及呼叫數。專項測試會另外紀錄未呼叫模型、驗證拒絕與請求失敗。

```bash
npm run build
PERSONA_CONTRACT_TRACE=1 node test/persona-runtime.test.cjs
```

實際 Gemini 可另用下列診斷指令選擇一個合成情境。每次只呼叫 Generator 三次，分別對應三種人格。結果是 JSONL，不讀取或寫入正式行程。

```bash
node --env-file-if-exists=.env scripts/diagnose-t13.cjs --slots-live
node --env-file-if-exists=.env scripts/diagnose-t13.cjs --empty-live
```

人工比較時，先核對時段、清單、確認與執行結果，再比較整句的自然度和關係感。同一簡短情境偶爾有相同回答屬於正常現象。
