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
