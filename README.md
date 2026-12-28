# Buy-Side 財經戰略情報終端（Finance Intel Agent）

> **線上互動情報終端**：[https://lohastaiwan.github.io/finance-intel-agent/](https://lohastaiwan.github.io/finance-intel-agent/)  
> **Google Sheets 雲端去重庫**：[AI_財經情報去重庫](https://docs.google.com/spreadsheets/d/1g2tC5_TUu1tlGyZzk0jQ3WuAvZNfNciTmAQ1h-3qlfU/edit)

專為**美、台、韓半導體供應鏈、AI 資本支出、總體經濟利率匯率與地緣貿易合規**打造的頂級買方機構（Buy-Side）全自動財經情報系統。

## 核心架構

1. **三層絕對過濾漏斗＋100 分制信噪比評分**（`.agent/skills/finance-news-filter/SKILL.md`）：強制剔除盤面雜訊、業配 MOU 與重複舊聞，僅保留 $\ge 75$ 分的高價值情報，並自動推演美／台／韓供應鏈傳導鏈、紅隊反方風險與艦長視角補充。
2. **雙重去重與防幻覺保護**：結合 `Asia/Taipei (GMT+8)` 動態日期鎖定（`after:昨日`）、SHA-256 `URL_Hash` 與標題雙字元 Jaccard 相似度（$\ge 55\%$ 攔截），徹底杜絕舊聞重炒。
3. **電腦關機全自動每日推播（雙引擎）**：
   - **引擎 A — Google Apps Script（`gas/Code.gs`）**：綁定 Google Sheets `AI_財經情報去重庫`，內建 4.3 分鐘防逾時保護與 `< 9 KB` 屬性防爆，執行 `setupDailyTrigger()` 即於每日台北時間 **07:00–08:00** 自動寄送 HTML 晨報至 Gmail。
   - **引擎 B — GitHub Actions（`.github/workflows/daily-intel.yml`）**：每日台北時間 **07:30** 自動呼叫 Gemini Google Search Grounding 更新 `data/reports.json`（同步刷新本 GitHub Pages 網頁）並透過 Gmail SMTP 推播晨報。
4. **網頁直連 Gemini 即時掃描**：前端內建 BYOK（`localStorage` 僅存本機）即時掃描引擎與 Gmail HTML 實機預覽器。

## 專案目錄結構

```text
.
├── index.html                                   # Buy-Side 互動財經情報終端
├── styles.css                                   # 紙本淺色／深色桌台雙模式設計系統
├── app.js                                       # 篩選、即時 Gemini 掃描、關鍵字管理與郵件預覽
├── .agent/skills/finance-news-filter/SKILL.md   # Antigravity Agent Skill 核心系統提示詞
├── gas/
│   ├── Code.gs                                  # Google Apps Script 正式自動化腳本
│   └── appsscript.json                          # GAS V8 + Asia/Taipei 設定檔
├── scripts/
│   ├── run_daily_intel.py                       # 零依賴 Python 每日情報與 Gmail SMTP 引擎
│   └── antigravity_trigger.py                   # Google AI Studio 雲端 Sandbox Trigger 腳本
├── .github/workflows/daily-intel.yml            # 每日 07:30 台北時間全自動排程
├── data/
│   ├── reports.json                             # 結構化每日戰略晨報資料集
│   ├── seen_news.json                           # 7 日滾動 URL 雜湊去重庫
│   └── watchlist.json                           # 動態追蹤關鍵字與四大領域權重
└── reports/                                     # 每日 Markdown 戰略晨報歸檔
```

## 快速啟用每日 Gmail 通知

### 方案 A：Google Apps Script（推薦・免設 App Password）
1. 開啟 [AI_財經情報去重庫](https://docs.google.com/spreadsheets/d/1g2tC5_TUu1tlGyZzk0jQ3WuAvZNfNciTmAQ1h-3qlfU/edit) →「擴充功能」→「Apps Script」。
2. 貼入 `gas/Code.gs`。
3. 至「專案設定 → 指令碼屬性」新增 `GEMINI_API_KEY`。
4. 執行 `runTestMode()` 驗證，再執行 `setupDailyTrigger()` 建立每日 07:00–08:00 自動排程。

### 方案 B：GitHub Actions（同步每日更新本網頁＋寄信）
前往本 Repo **Settings → Secrets and variables → Actions** 新增：
- `GEMINI_API_KEY`（必要：啟用每日自動更新網頁情報）
- `GMAIL_USER`（例如 `lohas007@gmail.com`）
- `GMAIL_APP_PASSWORD`（Google 帳戶應用程式密碼）
- `RECIPIENT_EMAIL`（選填，預設 `lohas007@gmail.com`）
