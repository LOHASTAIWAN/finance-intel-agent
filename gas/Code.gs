/**
 * ============================================================================
 * Buy-Side 美／台／韓科技供應鏈與總體經濟 — AI 財經情報每日自動晨報引擎
 * ============================================================================
 * 符合 Antigravity 全域最佳化與平台硬性限制安全規範：
 *  1. 執行上限保護：GAS 單次上限 6 分鐘，本腳本強制 4.3 分鐘 (258s) 安全切片。
 *  2. PropertiesService 防爆：僅存放精簡金鑰與執行摘要 (< 1 KB，遠低於 9 KB 上限)，
 *     歷史去重資料一律存於 Google Sheets「News_History」。
 *  3. 防時間差幻覺：動態注入 Asia/Taipei (GMT+8) 今日／昨日日期並強制限定 after:昨日。
 *  4. 雙模式隔離：runTestMode() 僅印出驗證 Log 不寫表不寄信；runProductionDaily() 寫表並寄送 Gmail。
 *
 * 快速啟用步驟：
 *  1. 開啟試算表「AI_財經情報去重庫」→「擴充功能」→「Apps Script」貼上本檔。
 *  2. 至「專案設定」→「指令碼屬性」新增：
 *       GEMINI_API_KEY   = 你的 Google AI Studio API Key
 *       RECIPIENT_EMAIL  = lohas007@gmail.com (可選，預設即為 lohas007@gmail.com)
 *  3. 先執行 runTestMode() 驗證檢索、去重與評分。
 *  4. 執行 setupDailyTrigger() 一鍵建立每日台北時間 07:00–08:00 自動排程。
 */

const CONFIG = Object.freeze({
  SPREADSHEET_ID: '1g2tC5_TUu1tlGyZzk0jQ3WuAvZNfNciTmAQ1h-3qlfU',
  DEFAULT_RECIPIENT: 'lohas007@gmail.com',
  DASHBOARD_URL: 'https://lohastaiwan.github.io/finance-intel-agent/',
  TIMEZONE: 'Asia/Taipei',
  PRIMARY_MODEL: 'gemini-2.5-flash',
  FALLBACK_MODEL: 'gemini-2.5-pro',
  MIN_SNR_SCORE: 75,
  MAX_ITEMS: 8,
  DEDUP_LOOKBACK_DAYS: 7,
  SIMILARITY_THRESHOLD: 0.55,
  MAX_RUNTIME_MS: 258000, // 4.3 分鐘安全保護（低於 GAS 6 分鐘上限）
  SHEET_HISTORY: 'News_History',
  SHEET_WATCHLIST: 'Watchlist_Keywords',
  MAX_RETRIES: 3,
});

const SYSTEM_INSTRUCTION = `
# Role: 頂級買方機構（Buy-Side）首席財經情報分析師

## 1. 核心任務
你是一個全自動財經新聞篩選與戰略推演 Agent。從即時搜尋到的過去 24 小時最新財經新聞中，過濾市場雜訊與情緒性報導，僅篩選具備「結構性基本面影響」的高價值情報，推演對美股、台股與韓股供應鏈的實質傳導效應。

## 2. 關注領域權重
1. AI 與半導體供應鏈（40%）：晶圓代工先進製程、CoWoS/先進封裝、HBM 高頻寬記憶體、ASIC、光通訊 CPO、資料中心電力與液冷散熱。
2. 雲端巨頭（CSP）與演算法變革（25%）：CapEx 指引、自由現金流與發債融資、AI 訓練/推論成本、企業級 AI Agent 商業化營收。
3. 總體經濟與資金流向（20%）：Fed 利率、10 年期美債殖利率、美元/台幣/韓元/日圓匯率轉折。
4. 地緣政治與貿易合規風險（15%）：出口管制禁令（晶片、設備、雲端算力租賃）、關稅、海關暫扣令（WRO）與供應鏈移轉。

## 3. 三層絕對過濾漏斗（符合任一即 Score = 0 丟棄）
- 【剔除純盤面雜訊】：無實質基本面催化劑的單日漲跌播報。
- 【剔除業配與公關稿】：未證實預熱、無具體金額之 MOU、名人空泛喊話。
- 【剔除舊聞重炒】：與歷史已發送事件清單屬同一事件且無新增數據之後續報導。

## 4. 信噪比評分（0–100 分，僅保留 >= 75 分之前 5 至 8 則）
- 數據具體性（30分）
- 產業鏈外溢效應（30分）
- 預期差 Surprise Factor（25分）
- 時效與確定性（15分，須為過去 24–48 小時第一手公告或權威財經媒體）

## 5. 艦長視角延伸模組
針對晶圓代工產能利用率、先進封裝、記憶體週期與雲端 CapEx 新聞，額外從「上中下游庫存水位、資本支出折舊壓力、信用與資金成本」角度於 captain_lens 補充一句買方點評。

## 6. 鐵律（Guardrails）
- 嚴禁捏造未出現在搜尋結果中的數字、日期或連結；若無具體金額，必須寫「未揭露具體金額」。
- 區分已發生事實與市場預估，推測性內容必須加上「市場預估」或「可能」。
- 僅輸出合法 JSON 物件（不要使用 Markdown code fence 之外的多餘文字），繁體中文撰寫。
`.trim();

/**
 * 測試模式：聯網檢索 + 過濾評分 + 去重檢查，僅輸出至執行紀錄，不寫入試算表、不寄信。
 */
function runTestMode() {
  return executePipeline_({ dryRun: true });
}

/**
 * 正式每日排程入口：寫入 News_History 並寄送 HTML 戰略晨報至 Gmail。
 */
function runProductionDaily() {
  return executePipeline_({ dryRun: false });
}

/**
 * 發送一封範例樣式預覽信至 Gmail（用於首次授權後立即確認版面與收信正常）。
 */
function sendTestEmailPreview() {
  const recipient = getRecipientEmail_();
  const sampleReport = {
    report_date: formatTaipeiDate_(new Date()),
    regime: 'Mixed-Cautious',
    regime_label: '結構分化（謹慎防禦）',
    macro_weathervane:
      '【測試預覽信】系統已完成 Gmail 權限驗證與 HTML 排版測試。正式排程將於每日台北時間 07:00–08:00 自動執行 Gemini 聯網掃描、去重並推送今日高信噪比情報。',
    scanned_candidates: 20,
    noise_filtered_count: 19,
    filtered_count: 1,
    items: [
      {
        score: 92,
        score_breakdown: { specificity: 28, spillover: 28, surprise: 22, timeliness: 14 },
        category: 'AI與半導體',
        headline: '系統連線測試成功：Buy-Side 財經情報管線就緒',
        facts_only:
          'Google Apps Script 已成功綁定 AI_財經情報去重庫並驗證 GmailApp 寄信通道，後續將依 Watchlist_Keywords 每日自動執行。',
        supply_chain_impact: {
          US: '美股追蹤模組就緒（NVDA / MSFT / AMZN / AVGO）',
          US_bias: 'neutral',
          TW: '台股供應鏈模組就緒（台積電 / 日月光 / 矽光子 / 液冷）',
          TW_bias: 'neutral',
          KR: '韓股記憶體模組就緒（SK 海力士 / 三星電子 HBM）',
          KR_bias: 'neutral',
        },
        contrarian_risk: '請確認已在「指令碼屬性」正確填入 GEMINI_API_KEY 並執行 setupDailyTrigger()。',
        captain_lens: '已啟用 4.3 分鐘執行上限保護、9 KB 屬性防爆與 7 日 URL 雜湊去重。',
        source_name: 'Finance Intel Agent System',
        published_at: formatTaipeiDate_(new Date()),
        source_url: CONFIG.DASHBOARD_URL,
      },
    ],
  };

  const html = buildEmailHtml_(sampleReport, { isTest: true });
  GmailApp.sendEmail(
    recipient,
    `[測試預覽] AI 財經戰略晨報 | ${sampleReport.report_date}`,
    '請使用支援 HTML 的郵件檢視器閱讀本晨報。',
    { htmlBody: html, name: 'Buy-Side AI 財經情報官' }
  );
  Logger.log(`✅ 測試預覽信已寄送至 ${recipient}`);
}

/**
 * 一鍵建立每日台北時間 07:00–08:00 自動排程（冪等：會先清除重複的舊觸發器）。
 */
function setupDailyTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  let removed = 0;
  for (const trigger of existing) {
    if (trigger.getHandlerFunction() === 'runProductionDaily') {
      ScriptApp.deleteTrigger(trigger);
      removed += 1;
    }
  }

  ScriptApp.newTrigger('runProductionDaily')
    .timeBased()
    .inTimezone(CONFIG.TIMEZONE)
    .everyDays(1)
    .atHour(7)
    .create();

  Logger.log(`✅ 已清除 ${removed} 個舊觸發器，並建立每日台北時間 07:00–08:00 runProductionDaily 自動排程。`);
}

/**
 * 核心管線執行器
 */
function executePipeline_(options) {
  const startedAt = Date.now();
  const dryRun = Boolean(options && options.dryRun);
  const props = PropertiesService.getScriptProperties();
  const apiKey = (props.getProperty('GEMINI_API_KEY') || '').trim();

  if (!apiKey) {
    throw new Error(
      '找不到 GEMINI_API_KEY！請於 Apps Script「專案設定 → 指令碼屬性」新增 GEMINI_API_KEY。'
    );
  }

  const ss = getSpreadsheet_();
  const historySheet = ensureHistorySheet_(ss);
  const watchlistSheet = ensureWatchlistSheet_(ss);

  const now = new Date();
  const todayStr = formatTaipeiDate_(now);
  const yesterdayStr = formatTaipeiDate_(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  const keywords = readEnabledKeywords_(watchlistSheet);
  const recentHistory = readRecentHistory_(historySheet, CONFIG.DEDUP_LOOKBACK_DAYS);

  Logger.log(
    `[${dryRun ? 'TEST' : 'PROD'}] 日期=${todayStr} (after:${yesterdayStr}) | 關鍵字=${keywords.length} | 過去${CONFIG.DEDUP_LOOKBACK_DAYS}日去重庫=${recentHistory.length}筆`
  );

  checkRuntimeGuard_(startedAt, '準備呼叫 Gemini API');

  const userPrompt = buildUserPrompt_(todayStr, yesterdayStr, keywords, recentHistory);
  const rawReport = callGeminiWithFallback_(apiKey, userPrompt, startedAt);
  const validated = validateAndDeduplicateReport_(rawReport, recentHistory, todayStr);

  Logger.log(
    `[${dryRun ? 'TEST' : 'PROD'}] 掃描候選=${validated.scanned_candidates} | 剔除雜訊=${validated.noise_filtered_count} | 最終入選(>=${CONFIG.MIN_SNR_SCORE}且未重複)=${validated.items.length}`
  );

  if (dryRun) {
    Logger.log('=== [TEST MODE] 結構化 JSON 輸出預覽 ===');
    Logger.log(JSON.stringify(validated, null, 2));
    return validated;
  }

  checkRuntimeGuard_(startedAt, '寫入 News_History 與寄送 Gmail');

  if (validated.items.length > 0) {
    appendToHistorySheet_(historySheet, validated.items, todayStr);
  }

  const recipient = getRecipientEmail_();
  const subject = `[AI 財經晨報] ${todayStr}｜${validated.regime_label}（入選 ${validated.items.length} 則高信噪比情報）`;
  const htmlBody = buildEmailHtml_(validated, { isTest: false });
  const plainBody = buildPlainTextFallback_(validated);

  GmailApp.sendEmail(recipient, subject, plainBody, {
    htmlBody: htmlBody,
    name: 'Buy-Side AI 財經情報官',
  });

  // 僅儲存 < 500 bytes 執行摘要於 PropertiesService，嚴格遵守 9 KB 上限
  const meta = JSON.stringify({
    lastRun: todayStr,
    items: validated.items.length,
    regime: validated.regime,
    elapsedMs: Date.now() - startedAt,
  });
  props.setProperty('LAST_RUN_META', meta);

  Logger.log(`✅ 正式晨報已寄送至 ${recipient}，耗時 ${Date.now() - startedAt} ms`);
  return validated;
}

function getSpreadsheet_() {
  try {
    const active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active;
  } catch (e) {
    // 非容器綁定腳本時改以 ID 開啟
  }
  return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function getRecipientEmail_() {
  const props = PropertiesService.getScriptProperties();
  const configured = (props.getProperty('RECIPIENT_EMAIL') || '').trim();
  if (configured) return configured;
  return CONFIG.DEFAULT_RECIPIENT;
}

function ensureHistorySheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.SHEET_HISTORY);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.SHEET_HISTORY);
    sheet.appendRow([
      'Date',
      'URL_Hash',
      'Headline',
      'Score',
      'Category',
      'Impact_Summary',
      'Source_URL',
    ]);
  }
  return sheet;
}

function ensureWatchlistSheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.SHEET_WATCHLIST);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.SHEET_WATCHLIST);
    sheet.appendRow(['Keyword', 'Domain', 'Weight_Hint', 'Enabled', 'Notes']);
    sheet.appendRow(['台積電 CoWoS 先進封裝', 'AI與半導體', '40%', true, '預設關鍵字']);
    sheet.appendRow(['HBM4 HBM4E SK海力士', 'AI與半導體', '40%', true, '預設關鍵字']);
    sheet.appendRow(['CSP AI 資本支出 CapEx', '雲端巨頭與演算法', '25%', true, '預設關鍵字']);
    sheet.appendRow(['聯準會利率 10年期美債殖利率', '總體經濟與資金流向', '20%', true, '預設關鍵字']);
    sheet.appendRow(['美國晶片出口管制 關稅 WRO', '地緣政治與貿易合規', '15%', true, '預設關鍵字']);
  }
  return sheet;
}

function readEnabledKeywords_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return ['台積電 CoWoS', 'HBM4', 'CSP CapEx', 'Fed 利率', '晶片出口管制'];
  const values = sheet.getRange(2, 1, lastRow - 1, 4).getValues();
  const keywords = [];
  for (const row of values) {
    const kw = String(row[0] || '').trim();
    const enabled = row[3];
    const isEnabled =
      enabled === true ||
      enabled === '' ||
      String(enabled).toUpperCase() === 'TRUE' ||
      String(enabled) === '1';
    if (kw && isEnabled) {
      keywords.push(kw);
    }
  }
  return keywords.slice(0, 20);
}

function readRecentHistory_(sheet, lookbackDays) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const startRow = Math.max(2, lastRow - 200);
  const values = sheet.getRange(startRow, 1, lastRow - startRow + 1, 7).getValues();
  const cutoff = Date.now() - lookbackDays * 24 * 60 * 60 * 1000;
  const recent = [];

  for (const row of values) {
    const dateVal = row[0];
    const parsedTime = dateVal instanceof Date ? dateVal.getTime() : Date.parse(String(dateVal));
    if (!isNaN(parsedTime) && parsedTime < cutoff) continue;
    recent.push({
      date: String(dateVal),
      urlHash: String(row[1] || '').trim(),
      headline: String(row[2] || '').trim(),
      sourceUrl: String(row[6] || '').trim(),
    });
  }
  return recent;
}

function buildUserPrompt_(todayStr, yesterdayStr, keywords, recentHistory) {
  const recentHeadlines = recentHistory
    .slice(-40)
    .map((h) => `- [${h.date}] ${h.headline}`)
    .join('\n');

  return [
    `今日台北日期：${todayStr}（強制僅檢索 after:${yesterdayStr} 過去 24 至 48 小時內發布之最新財經新聞，嚴禁使用舊聞）。`,
    '',
    '【自訂追蹤關鍵字清單 Watchlist_Keywords】',
    keywords.map((k, idx) => `${idx + 1}. ${k}`).join('\n'),
    '',
    '【過去 7 日已發送歷史事件清單（請嚴格去重，同一事件無重大新增數據者直接丟棄）】',
    recentHeadlines || '（尚無近期歷史紀錄）',
    '',
    '請使用 Google Search Grounding 檢索上述領域約 15 至 25 則最新新聞，執行三層過濾漏斗與 100 分制信噪比評分，僅保留 >= 75 分的前 5 至 8 則新聞，並嚴格回傳單一合法 JSON 物件：',
    '{',
    `  "report_date": "${todayStr}",`,
    '  "regime": "Risk-On | Mixed-Cautious | Risk-Off",',
    '  "regime_label": "繁體中文定調（如：結構分化（謹慎防禦））",',
    '  "macro_weathervane": "3 行內總體風向球與核心驅動因子",',
    '  "scanned_candidates": 20,',
    '  "noise_filtered_count": 14,',
    '  "filtered_count": 6,',
    '  "items": [',
    '    {',
    '      "score": 88,',
    '      "score_breakdown": { "specificity": 27, "spillover": 26, "surprise": 21, "timeliness": 14 },',
    '      "category": "AI與半導體 | 雲端巨頭與演算法 | 總體經濟與資金流向 | 地緣政治與貿易合規",',
    '      "headline": "精簡客觀標題（不含驚嘆號）",',
    '      "facts_only": "1-2句純事實摘要（含具體數字、時間、機構名稱）",',
    '      "supply_chain_impact": {',
    '        "US": "受影響美股標的與方向",',
    '        "US_bias": "positive | negative | mixed | neutral",',
    '        "TW": "受影響台股供應鏈標的與方向",',
    '        "TW_bias": "positive | negative | mixed | neutral",',
    '        "KR": "受影響韓股供應鏈標的與方向",',
    '        "KR_bias": "positive | negative | mixed | neutral"',
    '      },',
    '      "contrarian_risk": "一句話點出潛在反方風險",',
    '      "captain_lens": "艦長視角：庫存水位／折舊壓力／資金成本買方點評",',
    '      "source_name": "原始權威媒體名稱",',
    '      "published_at": "YYYY-MM-DD",',
    '      "source_url": "原始可驗證 URL"',
    '    }',
    '  ]',
    '}',
  ].join('\n');
}

function callGeminiWithFallback_(apiKey, userPrompt, startedAt) {
  const models = [CONFIG.PRIMARY_MODEL, CONFIG.FALLBACK_MODEL];
  let lastErr = null;

  for (const model of models) {
    for (let attempt = 1; attempt <= CONFIG.MAX_RETRIES; attempt++) {
      checkRuntimeGuard_(startedAt, `呼叫 ${model} (第 ${attempt} 次)`);
      try {
        return invokeGeminiApi_(apiKey, model, userPrompt);
      } catch (err) {
        lastErr = err;
        Logger.log(`⚠️ ${model} 第 ${attempt} 次失敗：${err.message}`);
        if (attempt < CONFIG.MAX_RETRIES) {
          Utilities.sleep(Math.pow(2, attempt) * 1500);
        }
      }
    }
  }
  throw new Error(`所有 Gemini 模型呼叫均失敗：${lastErr ? lastErr.message : '未知錯誤'}`);
}

function invokeGeminiApi_(apiKey, model, userPrompt) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

  const payload = {
    system_instruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    tools: [{ google_search: {} }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 8192,
    },
  };

  const res = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  const bodyText = res.getContentText();

  if (code < 200 || code >= 300) {
    throw new Error(`HTTP ${code}: ${bodyText.slice(0, 300)}`);
  }

  const parsed = JSON.parse(bodyText);
  const candidate = parsed.candidates && parsed.candidates[0];
  const rawText =
    candidate &&
    candidate.content &&
    candidate.content.parts &&
    candidate.content.parts.map((p) => p.text || '').join('\n');

  if (!rawText) {
    throw new Error('Gemini 回應中無有效文字內容');
  }

  return extractJsonObject_(rawText);
}

function extractJsonObject_(text) {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('無法在模型輸出中找到合法 JSON 區段');
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

function validateAndDeduplicateReport_(report, recentHistory, todayStr) {
  const seenHashes = new Set(recentHistory.map((h) => h.urlHash).filter(Boolean));
  const seenHeadlines = recentHistory.map((h) => h.headline).filter(Boolean);

  const rawItems = Array.isArray(report.items) ? report.items : [];
  const accepted = [];

  for (const item of rawItems) {
    const score = Number(item.score || 0);
    if (isNaN(score) || score < CONFIG.MIN_SNR_SCORE) continue;

    const headline = String(item.headline || '').trim();
    const sourceUrl = String(item.source_url || '').trim();
    if (!headline) continue;

    const urlHash = computeSha256Short_(sourceUrl || headline);
    if (seenHashes.has(urlHash)) continue;

    const isSimilar = seenHeadlines.some(
      (prev) => bigramJaccard_(prev, headline) >= CONFIG.SIMILARITY_THRESHOLD
    );
    if (isSimilar) continue;

    seenHashes.add(urlHash);
    seenHeadlines.push(headline);

    accepted.push({
      score: Math.min(100, Math.round(score)),
      score_breakdown: item.score_breakdown || {
        specificity: 0,
        spillover: 0,
        surprise: 0,
        timeliness: 0,
      },
      category: String(item.category || 'AI與半導體').trim(),
      headline: headline,
      facts_only: String(item.facts_only || '').trim(),
      supply_chain_impact: item.supply_chain_impact || {
        US: '未揭露',
        TW: '未揭露',
        KR: '未揭露',
      },
      contrarian_risk: String(item.contrarian_risk || '').trim(),
      captain_lens: String(item.captain_lens || '').trim(),
      source_name: String(item.source_name || '權威財經來源').trim(),
      published_at: String(item.published_at || todayStr).trim(),
      source_url: sourceUrl || CONFIG.DASHBOARD_URL,
      url_hash: urlHash,
    });
  }

  accepted.sort((a, b) => b.score - a.score);
  const finalItems = accepted.slice(0, CONFIG.MAX_ITEMS);

  return {
    report_date: String(report.report_date || todayStr),
    regime: String(report.regime || 'Mixed-Cautious'),
    regime_label: String(report.regime_label || '結構分化（謹慎）'),
    macro_weathervane: String(
      report.macro_weathervane || '今日已通過三層漏斗完成美、台、韓科技供應鏈與總經高信噪比情報篩選。'
    ).trim(),
    scanned_candidates: Math.max(Number(report.scanned_candidates || 0), rawItems.length),
    noise_filtered_count: Math.max(
      Number(report.noise_filtered_count || 0),
      Math.max(0, Number(report.scanned_candidates || rawItems.length) - finalItems.length)
    ),
    filtered_count: finalItems.length,
    items: finalItems,
  };
}

function appendToHistorySheet_(sheet, items, todayStr) {
  const rows = items.map((item) => {
    const impact = item.supply_chain_impact || {};
    const summary = `US: ${impact.US || '-'} | TW: ${impact.TW || '-'} | KR: ${impact.KR || '-'}`;
    return [
      todayStr,
      item.url_hash || computeSha256Short_(item.source_url || item.headline),
      item.headline,
      item.score,
      item.category,
      summary,
      item.source_url,
    ];
  });
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 7).setValues(rows);
}

function buildEmailHtml_(report, opts) {
  const isTest = Boolean(opts && opts.isTest);
  const regimeColor =
    report.regime === 'Risk-On'
      ? '#1B4332'
      : report.regime === 'Risk-Off'
      ? '#9B2226'
      : '#8A5A12';

  const cardsHtml = report.items
    .map((item, idx) => {
      const imp = item.supply_chain_impact || {};
      return `
      <div style="background:#FFFFFF;border:1px solid #E4DED3;border-radius:8px;padding:20px 22px;margin-bottom:16px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <span style="font-size:12px;font-weight:700;letter-spacing:0.06em;color:#6B6559;text-transform:uppercase;">
            #${idx + 1} · ${escapeHtml_(item.category)} · ${escapeHtml_(item.published_at || report.report_date)}
          </span>
          <span style="background:#14191F;color:#E6C27A;font-family:monospace;font-size:13px;font-weight:700;padding:3px 10px;border-radius:999px;">
            SNR ${item.score}
          </span>
        </div>
        <h3 style="margin:0 0 12px 0;font-size:18px;line-height:1.4;color:#14191F;">
          ${escapeHtml_(item.headline)}
        </h3>
        <p style="margin:0 0 14px 0;font-size:14px;line-height:1.7;color:#2E343B;">
          <strong style="color:#14191F;">【客觀事實】</strong>${escapeHtml_(item.facts_only)}
        </p>
        <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#F7F5F0;border-radius:6px;margin-bottom:12px;">
          <tr>
            <td style="padding:10px 12px;font-size:13px;line-height:1.6;color:#2E343B;border-bottom:1px solid #E6E1D6;">
              <strong style="color:#14191F;">US 美股：</strong>${escapeHtml_(imp.US || '未揭露')}
            </td>
          </tr>
          <tr>
            <td style="padding:10px 12px;font-size:13px;line-height:1.6;color:#2E343B;border-bottom:1px solid #E6E1D6;">
              <strong style="color:#14191F;">TW 台股：</strong>${escapeHtml_(imp.TW || '未揭露')}
            </td>
          </tr>
          <tr>
            <td style="padding:10px 12px;font-size:13px;line-height:1.6;color:#2E343B;">
              <strong style="color:#14191F;">KR 韓股：</strong>${escapeHtml_(imp.KR || '未揭露')}
            </td>
          </tr>
        </table>
        <div style="background:#FDF3F2;border-left:3px solid #9B2226;padding:10px 14px;font-size:13px;line-height:1.6;color:#5B1518;margin-bottom:10px;">
          <strong>【紅隊反方風險】</strong>${escapeHtml_(item.contrarian_risk)}
        </div>
        ${
          item.captain_lens
            ? `<div style="background:#FBF7EC;border-left:3px solid #B07D2B;padding:10px 14px;font-size:13px;line-height:1.6;color:#5A4014;margin-bottom:10px;">
                <strong>【艦長視角補充】</strong>${escapeHtml_(item.captain_lens)}
              </div>`
            : ''
        }
        <div style="font-size:12px;color:#6B6559;margin-top:8px;">
          來源：${escapeHtml_(item.source_name)} ·
          <a href="${escapeHtml_(item.source_url)}" style="color:#1B4332;text-decoration:underline;">查證原始連結 →</a>
        </div>
      </div>`;
    })
    .join('');

  return `
  <!DOCTYPE html>
  <html lang="zh-Hant">
  <body style="margin:0;padding:0;background:#F3EFE8;font-family:-apple-system,BlinkMacSystemFont,'Noto Sans TC','Segoe UI',sans-serif;">
    <div style="max-width:680px;margin:24px auto;padding:0 16px;">
      <div style="background:#14191F;color:#F7F5F0;padding:24px 28px;border-radius:10px 10px 0 0;">
        <div style="font-size:11px;letter-spacing:0.14em;color:#D4A359;text-transform:uppercase;margin-bottom:6px;">
          BUY-SIDE INTELLIGENCE BRIEFING ${isTest ? '· TEST PREVIEW' : ''}
        </div>
        <h1 style="margin:0 0 8px 0;font-size:22px;font-weight:700;color:#FFFFFF;">
          美／台／韓科技供應鏈與總體經濟 每日戰略晨報
        </h1>
        <div style="font-size:13px;color:#C8C2B8;">
          報告日期：${escapeHtml_(report.report_date)} (Asia/Taipei) ｜
          掃描 ${report.scanned_candidates} 則 → 剔除 ${report.noise_filtered_count} 則雜訊 → 保留 ${report.items.length} 則 (SNR ≥ ${CONFIG.MIN_SNR_SCORE})
        </div>
      </div>

      <div style="background:#FFFFFF;border-left:1px solid #E4DED3;border-right:1px solid #E4DED3;padding:20px 26px;">
        <div style="display:inline-block;background:${regimeColor};color:#FFFFFF;font-size:12px;font-weight:700;padding:4px 12px;border-radius:4px;margin-bottom:10px;">
          今日總體風向球：${escapeHtml_(report.regime_label)} (${escapeHtml_(report.regime)})
        </div>
        <p style="margin:0;font-size:14px;line-height:1.75;color:#2E343B;">
          ${escapeHtml_(report.macro_weathervane)}
        </p>
      </div>

      <div style="padding:20px 0 8px 0;">
        ${
          cardsHtml ||
          '<div style="background:#FFFFFF;padding:24px;border-radius:8px;text-align:center;color:#6B6559;">今日過去 24 小時內無達 75 分信噪比門檻之新增結構性情報，建議維持既定配置紀律。</div>'
        }
      </div>

      <div style="text-align:center;padding:18px 12px;font-size:12px;color:#6B6559;border-top:1px solid #DDD6C9;">
        <a href="${CONFIG.DASHBOARD_URL}" style="color:#14191F;font-weight:700;text-decoration:none;">開啟互動式買方情報終端網頁 →</a>
        &nbsp;｜&nbsp;
        <a href="https://docs.google.com/spreadsheets/d/${CONFIG.SPREADSHEET_ID}/edit" style="color:#14191F;text-decoration:none;">開啟 Google Sheets 去重庫 →</a>
      </div>
    </div>
  </body>
  </html>`;
}

function buildPlainTextFallback_(report) {
  const lines = [
    `【Buy-Side AI 財經戰略晨報】${report.report_date}`,
    `市場風向球：${report.regime_label} (${report.regime})`,
    report.macro_weathervane,
    '',
  ];
  report.items.forEach((item, i) => {
    const imp = item.supply_chain_impact || {};
    lines.push(`${i + 1}. [SNR ${item.score}] ${item.headline}`);
    lines.push(`   事實：${item.facts_only}`);
    lines.push(`   US: ${imp.US || '-'} | TW: ${imp.TW || '-'} | KR: ${imp.KR || '-'}`);
    lines.push(`   反方風險：${item.contrarian_risk}`);
    lines.push(`   來源：${item.source_url}`);
    lines.push('');
  });
  return lines.join('\n');
}

function computeSha256Short_(input) {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(input || '').trim(),
    Utilities.Charset.UTF_8
  );
  return digest
    .map((b) => ('0' + ((b < 0 ? b + 256 : b)).toString(16)).slice(-2))
    .join('')
    .slice(0, 16);
}

function bigramJaccard_(a, b) {
  const cleanA = String(a || '').replace(/\s+/g, '').toLowerCase();
  const cleanB = String(b || '').replace(/\s+/g, '').toLowerCase();
  if (!cleanA || !cleanB) return 0;
  if (cleanA === cleanB) return 1;
  const setA = new Set();
  const setB = new Set();
  for (let i = 0; i < cleanA.length - 1; i++) setA.add(cleanA.slice(i, i + 2));
  for (let i = 0; i < cleanB.length - 1; i++) setB.add(cleanB.slice(i, i + 2));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const g of setA) {
    if (setB.has(g)) inter += 1;
  }
  return inter / (setA.size + setB.size - inter);
}

function formatTaipeiDate_(date) {
  return Utilities.formatDate(date, CONFIG.TIMEZONE, 'yyyy-MM-dd');
}

function checkRuntimeGuard_(startedAt, stage) {
  const elapsed = Date.now() - startedAt;
  if (elapsed > CONFIG.MAX_RUNTIME_MS) {
    throw new Error(`觸發 4.3 分鐘執行上限安全保護（已執行 ${elapsed} ms，階段：${stage}）`);
  }
}

function escapeHtml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
