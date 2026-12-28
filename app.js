/* ==========================================================================
   Buy-Side Finance Intelligence Terminal — Client Application Logic
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEYS = {
    THEME: 'fia_theme_v1',
    API_KEY: 'fia_gemini_api_key_v1',
    WATCHLIST: 'fia_watchlist_v1',
    LOCAL_REPORTS: 'fia_local_reports_v1',
    LOCAL_SEEN: 'fia_local_seen_v1',
  };

  const DEFAULT_SHEET_URL =
    'https://docs.google.com/spreadsheets/d/1g2tC5_TUu1tlGyZzk0jQ3WuAvZNfNciTmAQ1h-3qlfU/edit';
  const DASHBOARD_URL = 'https://lohastaiwan.github.io/finance-intel-agent/';
  const DEFAULT_RECIPIENT = 'lohas007@gmail.com';

  const state = {
    reports: [],
    selectedDate: '',
    seenHistory: [],
    watchlist: [],
    activeDomain: 'ALL',
    minScore: 75,
    searchQuery: '',
    activeView: 'briefing',
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast-banner');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3200);
  }

  async function sha256Short(text) {
    const data = new TextEncoder().encode(String(text || '').trim());
    if (window.crypto && window.crypto.subtle) {
      const digest = await window.crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 16);
    }
    let hash = 2166136261;
    for (const byte of data) {
      hash ^= byte;
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(16, '0');
  }

  function bigramJaccard(a, b) {
    const cleanA = String(a || '').replace(/\s+/g, '').toLowerCase();
    const cleanB = String(b || '').replace(/\s+/g, '').toLowerCase();
    if (!cleanA || !cleanB) return 0;
    if (cleanA === cleanB) return 1;
    const setA = new Set();
    const setB = new Set();
    for (let i = 0; i < cleanA.length - 1; i++) setA.add(cleanA.slice(i, i + 2));
    for (let i = 0; i < cleanB.length - 1; i++) setB.add(cleanB.slice(i, i + 2));
    if (!setA.size || !setB.size) return 0;
    let inter = 0;
    for (const g of setA) if (setB.has(g)) inter++;
    return inter / (setA.size + setB.size - inter);
  }

  function getTaipeiDateStr(offsetDays = 0) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }

  /* ---- Theme ---- */
  function initTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.THEME) || 'light';
    applyTheme(saved);
    $('#btn-theme-toggle')?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      localStorage.setItem(STORAGE_KEYS.THEME, next);
    });
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const lbl = $('#theme-toggle-label');
    if (lbl) lbl.textContent = theme === 'dark' ? '紙本淺色' : '深色桌台';
  }

  /* ---- Navigation ---- */
  function switchView(viewName) {
    state.activeView = viewName;
    $$('.nav-tab').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.view === viewName);
    });
    $$('.view-panel').forEach((panel) => {
      const match = panel.id === `view-${viewName}`;
      panel.classList.toggle('is-active', match);
      panel.hidden = !match;
    });
    if (viewName === 'automation') {
      renderEmailPreview();
    }
  }

  /* ---- Data Loading ---- */
  async function loadInitialData() {
    const [reportsRes, watchlistRes, seenRes] = await Promise.all([
      fetch('./data/reports.json').then((r) => r.json()),
      fetch('./data/watchlist.json').then((r) => r.json()),
      fetch('./data/seen_news.json').then((r) => r.json()),
    ]);

    const localReports = JSON.parse(localStorage.getItem(STORAGE_KEYS.LOCAL_REPORTS) || '[]');
    const mergedByDate = new Map();
    (reportsRes.reports || []).forEach((rep) => mergedByDate.set(rep.report_date, rep));
    localReports.forEach((rep) => mergedByDate.set(rep.report_date, rep));

    state.reports = Array.from(mergedByDate.values()).sort((a, b) =>
      String(b.report_date).localeCompare(String(a.report_date))
    );
    state.selectedDate = state.reports[0]?.report_date || '';

    const savedWatchlist = localStorage.getItem(STORAGE_KEYS.WATCHLIST);
    state.watchlist = savedWatchlist ? JSON.parse(savedWatchlist) : watchlistRes.keywords || [];

    const localSeen = JSON.parse(localStorage.getItem(STORAGE_KEYS.LOCAL_SEEN) || '[]');
    const seenMap = new Map();
    [...(seenRes || []), ...localSeen].forEach((row) => {
      if (row && row.url_hash) seenMap.set(row.url_hash, row);
    });
    state.seenHistory = Array.from(seenMap.values()).sort((a, b) =>
      String(b.date).localeCompare(String(a.date))
    );

    const updatedStamp = $('#header-updated-stamp');
    if (updatedStamp) {
      const latest = state.reports[0];
      updatedStamp.textContent = latest
        ? `最後更新：${latest.report_date} (Asia/Taipei)`
        : '尚無報表資料';
    }

    populateDateSelector();
    renderBriefing();
    renderWatchlist();
    renderSeenHistory();
    renderEmailPreview();
  }

  function getCurrentReport() {
    return state.reports.find((r) => r.report_date === state.selectedDate) || state.reports[0] || null;
  }

  function populateDateSelector() {
    const sel = $('#report-date-select');
    if (!sel) return;
    sel.innerHTML = state.reports
      .map(
        (r) =>
          `<option value="${escapeHtml(r.report_date)}"${
            r.report_date === state.selectedDate ? ' selected' : ''
          }>${escapeHtml(r.report_date)}（${(r.items || []).length} 則）</option>`
      )
      .join('');
  }

  /* ---- Render Briefing ---- */
  function biasLabel(bias) {
    switch (bias) {
      case 'positive':
        return { text: '利多', cls: 'bias-positive' };
      case 'negative':
        return { text: '承壓', cls: 'bias-negative' };
      case 'mixed':
        return { text: '分化', cls: 'bias-mixed' };
      default:
        return { text: '中性', cls: 'bias-neutral' };
    }
  }

  function renderBriefing() {
    const report = getCurrentReport();
    if (!report) return;

    const regimeEl = $('#regime-badge');
    if (regimeEl) {
      regimeEl.textContent = `今日風向球：${report.regime_label || '結構分化'}`;
      regimeEl.dataset.regime = report.regime || 'Mixed-Cautious';
    }
    const regimeCode = $('#regime-code');
    if (regimeCode) regimeCode.textContent = report.regime || 'Mixed-Cautious';

    const weatherEl = $('#macro-weathervane-text');
    if (weatherEl) weatherEl.textContent = report.macro_weathervane || '';

    const items = report.items || [];
    const scanned = Number(report.scanned_candidates || items.length);
    const noise = Number(report.noise_filtered_count ?? Math.max(0, scanned - items.length));
    const avgScore = items.length
      ? (items.reduce((acc, it) => acc + Number(it.score || 0), 0) / items.length).toFixed(1)
      : '0.0';
    const filterRate = scanned > 0 ? `${Math.round((noise / scanned) * 100)}%` : '0%';

    $('#metric-scanned').textContent = `${scanned} 則`;
    $('#metric-noise').textContent = `${noise} 則`;
    $('#metric-passed').textContent = `${items.length} 則`;
    $('#metric-avg-score').textContent = `${avgScore} 分`;
    $('#metric-filter-rate').textContent = filterRate;
    $('#nav-briefing-count').textContent = String(items.length);

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (Number(item.score || 0) < state.minScore) return false;
      if (state.activeDomain !== 'ALL' && item.category !== state.activeDomain) return false;
      if (q) {
        const hay = [
          item.headline,
          item.facts_only,
          item.category,
          item.contrarian_risk,
          item.captain_lens,
          item.source_name,
          item.supply_chain_impact?.US,
          item.supply_chain_impact?.TW,
          item.supply_chain_impact?.KR,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const feed = $('#intel-feed');
    if (!feed) return;

    if (!filtered.length) {
      feed.innerHTML = `<div class="empty-state">目前篩選條件下無符合情報，請嘗試調降最低 SNR 門檻或切換「全部領域」。</div>`;
      return;
    }

    feed.innerHTML = filtered
      .map((item, idx) => {
        const imp = item.supply_chain_impact || {};
        const usB = biasLabel(imp.US_bias);
        const twB = biasLabel(imp.TW_bias);
        const krB = biasLabel(imp.KR_bias);
        const bd = item.score_breakdown || {};
        const spec = Number(bd.specificity || 0);
        const spill = Number(bd.spillover || 0);
        const surp = Number(bd.surprise || 0);
        const timeS = Number(bd.timeliness || 0);
        const bdId = `bd-${escapeHtml(item.id || idx)}`;

        return `
        <article class="intel-card" data-id="${escapeHtml(item.id || idx)}">
          <div class="intel-header">
            <div class="intel-meta">
              <span class="intel-rank">#${idx + 1}</span>
              <span class="intel-category">${escapeHtml(item.category)}</span>
              <span class="mono">${escapeHtml(item.published_at || report.report_date)}</span>
              <span>·</span>
              <span>${escapeHtml(item.source_name || '權威媒體')}</span>
            </div>
            <button
              class="snr-badge"
              type="button"
              data-toggle-breakdown="${bdId}"
              aria-expanded="false"
              title="點擊展開 4 項信噪比評分細項"
            >
              <span class="snr-badge-label">SNR</span>
              <span class="snr-badge-val">${Number(item.score || 0)}</span>
            </button>
          </div>

          <div class="breakdown-bar" id="${bdId}" hidden>
            <div class="breakdown-item">
              <div class="breakdown-head"><span>數據具體性</span><strong class="mono">${spec}/30</strong></div>
              <div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, (spec / 30) * 100)}%"></div></div>
            </div>
            <div class="breakdown-item">
              <div class="breakdown-head"><span>產業鏈外溢</span><strong class="mono">${spill}/30</strong></div>
              <div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, (spill / 30) * 100)}%"></div></div>
            </div>
            <div class="breakdown-item">
              <div class="breakdown-head"><span>預期差 Surprise</span><strong class="mono">${surp}/25</strong></div>
              <div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, (surp / 25) * 100)}%"></div></div>
            </div>
            <div class="breakdown-item">
              <div class="breakdown-head"><span>時效與確定性</span><strong class="mono">${timeS}/15</strong></div>
              <div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, (timeS / 15) * 100)}%"></div></div>
            </div>
          </div>

          <h2 class="intel-headline">${escapeHtml(item.headline)}</h2>
          <p class="intel-facts"><strong>【客觀事實】</strong>${escapeHtml(item.facts_only)}</p>

          <div class="chain-grid" aria-label="美台韓供應鏈傳導分析">
            <div class="chain-cell">
              <div class="chain-head">
                <span class="chain-region">US 美股</span>
                <span class="bias-tag ${usB.cls}">${usB.text}</span>
              </div>
              <p class="chain-body">${escapeHtml(imp.US || '未揭露')}</p>
            </div>
            <div class="chain-cell">
              <div class="chain-head">
                <span class="chain-region">TW 台股</span>
                <span class="bias-tag ${twB.cls}">${twB.text}</span>
              </div>
              <p class="chain-body">${escapeHtml(imp.TW || '未揭露')}</p>
            </div>
            <div class="chain-cell">
              <div class="chain-head">
                <span class="chain-region">KR 韓股</span>
                <span class="bias-tag ${krB.cls}">${krB.text}</span>
              </div>
              <p class="chain-body">${escapeHtml(imp.KR || '未揭露')}</p>
            </div>
          </div>

          <div class="callouts-stack">
            <div class="callout callout-risk">
              <span class="callout-label">紅隊反方風險（CONTRARIAN RISK）</span>
              ${escapeHtml(item.contrarian_risk)}
            </div>
            <div class="callout callout-captain">
              <span class="callout-label">艦長買方視角（CAPTAIN'S LENS）</span>
              ${escapeHtml(item.captain_lens || '持續追蹤庫存水位、資本支出折舊週期與信用利差變化。')}
            </div>
          </div>

          <div class="intel-footer">
            <span class="mono">URL_Hash: ${escapeHtml(item.url_hash || 'verified')}</span>
            <div class="source-actions">
              <button class="mini-btn" type="button" data-copy-item-idx="${idx}">複製摘要</button>
              <a class="source-link" href="${escapeHtml(item.source_url)}" target="_blank" rel="noopener noreferrer">
                查證原始報導（${escapeHtml(item.source_name || '連結')}）↗
              </a>
            </div>
          </div>
        </article>`;
      })
      .join('');

    // Wire breakdown toggles and copy item buttons
    feed.querySelectorAll('[data-toggle-breakdown]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = document.getElementById(btn.dataset.toggleBreakdown);
        if (!target) return;
        const expanded = !target.hidden;
        target.hidden = expanded;
        btn.setAttribute('aria-expanded', String(!expanded));
      });
    });

    feed.querySelectorAll('[data-copy-item-idx]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = filtered[Number(btn.dataset.copyItemIdx)];
        if (!item) return;
        const text = [
          `[${item.score}分｜${item.category}] ${item.headline}`,
          `【客觀事實】${item.facts_only}`,
          `【US】${item.supply_chain_impact?.US || ''}`,
          `【TW】${item.supply_chain_impact?.TW || ''}`,
          `【KR】${item.supply_chain_impact?.KR || ''}`,
          `【紅隊風險】${item.contrarian_risk}`,
          `來源：${item.source_url}`,
        ].join('\n');
        await navigator.clipboard.writeText(text);
        showToast('已複製該則情報摘要至剪貼簿');
      });
    });
  }

  /* ---- Watchlist & Seen History ---- */
  function saveWatchlist() {
    localStorage.setItem(STORAGE_KEYS.WATCHLIST, JSON.stringify(state.watchlist));
  }

  function renderWatchlist() {
    const grid = $('#watchlist-grid');
    if (!grid) return;
    grid.innerHTML = state.watchlist
      .map(
        (kw, idx) => `
        <div class="kw-card${kw.enabled ? '' : ' is-disabled'}">
          <div class="kw-top">
            <span class="kw-title">${escapeHtml(kw.keyword)}</span>
            <div class="kw-actions">
              <button class="mini-btn" type="button" data-toggle-kw="${idx}">${kw.enabled ? '停用' : '啟用'}</button>
              <button class="mini-btn" type="button" data-del-kw="${idx}">移除</button>
            </div>
          </div>
          <div class="kw-note">${escapeHtml(kw.note || '自訂追蹤主題')}</div>
          <div class="kw-meta">
            <span>${escapeHtml(kw.domain)}</span>
            <span class="mono">${kw.enabled ? 'ACTIVE' : 'PAUSED'}</span>
          </div>
        </div>`
      )
      .join('');

    grid.querySelectorAll('[data-toggle-kw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.toggleKw);
        state.watchlist[i].enabled = !state.watchlist[i].enabled;
        saveWatchlist();
        renderWatchlist();
      });
    });

    grid.querySelectorAll('[data-del-kw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.delKw);
        state.watchlist.splice(i, 1);
        saveWatchlist();
        renderWatchlist();
        showToast('已移除追蹤關鍵字');
      });
    });
  }

  function renderSeenHistory() {
    const tbody = $('#seen-history-tbody');
    const badge = $('#seen-count-badge');
    if (badge) badge.textContent = `${state.seenHistory.length} 筆活躍指紋`;
    if (!tbody) return;
    tbody.innerHTML = state.seenHistory
      .map(
        (row) => `
        <tr>
          <td class="mono">${escapeHtml(row.date)}</td>
          <td class="mono">${escapeHtml(row.url_hash)}</td>
          <td>${escapeHtml(row.category || '-')}</td>
          <td class="mono"><strong>${escapeHtml(row.score ?? '-')}</strong></td>
          <td>${escapeHtml(row.headline)}</td>
          <td><a class="source-link" href="${escapeHtml(row.source_url)}" target="_blank" rel="noopener noreferrer">開啟 ↗</a></td>
        </tr>`
      )
      .join('');
  }

  /* ---- Exports & Email HTML Renderer ---- */
  function buildMarkdown(report) {
    const lines = [
      `# Buy-Side 財經戰略晨報｜${report.report_date}`,
      '',
      `> **今日總體風向球**：${report.regime_label} (${report.regime})  `,
      `> ${report.macro_weathervane}`,
      '',
      `- 掃描候選：${report.scanned_candidates} 則｜剔除雜訊：${report.noise_filtered_count} 則｜入選情報：${(report.items || []).length} 則（SNR ≥ 75）`,
      '',
      '---',
      '',
    ];
    (report.items || []).forEach((item, i) => {
      const imp = item.supply_chain_impact || {};
      lines.push(`## ${i + 1}. [${item.score} 分｜${item.category}] ${item.headline}`);
      lines.push('');
      lines.push(`- **【客觀事實】** ${item.facts_only}`);
      lines.push(`- **【US 美股】** ${imp.US || ''}`);
      lines.push(`- **【TW 台股】** ${imp.TW || ''}`);
      lines.push(`- **【KR 韓股】** ${imp.KR || ''}`);
      lines.push(`- **【紅隊反方風險】** ${item.contrarian_risk}`);
      if (item.captain_lens) lines.push(`- **【艦長視角補充】** ${item.captain_lens}`);
      lines.push(`- **【溯源查證】** ${item.source_name} (${item.published_at}) — ${item.source_url}`);
      lines.push('');
    });
    return lines.join('\n');
  }

  function buildEmailHtml(report) {
    const regimeColor =
      report.regime === 'Risk-On'
        ? '#1B4332'
        : report.regime === 'Risk-Off'
        ? '#9B2226'
        : '#8A5A12';

    const cards = (report.items || [])
      .map((item, idx) => {
        const imp = item.supply_chain_impact || {};
        return `
        <div style="background:#FFFFFF;border:1px solid #E4DED3;border-radius:8px;padding:18px 20px;margin-bottom:14px;">
          <div style="font-size:12px;font-weight:700;color:#6B6559;margin-bottom:8px;">
            #${idx + 1} · ${escapeHtml(item.category)} · ${escapeHtml(item.published_at || report.report_date)}
            <span style="float:right;background:#14191F;color:#E6C27A;font-family:monospace;padding:2px 9px;border-radius:999px;">SNR ${item.score}</span>
          </div>
          <h3 style="margin:0 0 10px 0;font-size:17px;line-height:1.45;color:#14191F;">${escapeHtml(item.headline)}</h3>
          <p style="margin:0 0 12px 0;font-size:14px;line-height:1.7;color:#2E343B;"><strong>【客觀事實】</strong>${escapeHtml(item.facts_only)}</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#F7F5F0;border-radius:6px;margin-bottom:10px;">
            <tr><td style="padding:8px 12px;font-size:13px;border-bottom:1px solid #E6E1D6;"><strong>US 美股：</strong>${escapeHtml(imp.US || '')}</td></tr>
            <tr><td style="padding:8px 12px;font-size:13px;border-bottom:1px solid #E6E1D6;"><strong>TW 台股：</strong>${escapeHtml(imp.TW || '')}</td></tr>
            <tr><td style="padding:8px 12px;font-size:13px;"><strong>KR 韓股：</strong>${escapeHtml(imp.KR || '')}</td></tr>
          </table>
          <div style="background:#FDF3F2;border-left:3px solid #9B2226;padding:9px 13px;font-size:13px;line-height:1.6;color:#5B1518;margin-bottom:8px;">
            <strong>【紅隊反方風險】</strong>${escapeHtml(item.contrarian_risk)}
          </div>
          ${
            item.captain_lens
              ? `<div style="background:#FBF7EC;border-left:3px solid #B07D2B;padding:9px 13px;font-size:13px;line-height:1.6;color:#5A4014;margin-bottom:8px;">
                  <strong>【艦長視角補充】</strong>${escapeHtml(item.captain_lens)}
                </div>`
              : ''
          }
          <div style="font-size:12px;color:#6B6559;">
            來源：${escapeHtml(item.source_name)} · <a href="${escapeHtml(item.source_url)}" target="_blank" style="color:#1B4332;">查證原始連結 →</a>
          </div>
        </div>`;
      })
      .join('');

    return `<!DOCTYPE html>
<html lang="zh-Hant">
<body style="margin:0;padding:0;background:#F3EFE8;font-family:-apple-system,BlinkMacSystemFont,'Noto Sans TC','Segoe UI',sans-serif;">
  <div style="max-width:660px;margin:20px auto;padding:0 14px;">
    <div style="background:#14191F;color:#F7F5F0;padding:22px 24px;border-radius:10px 10px 0 0;">
      <div style="font-size:11px;letter-spacing:0.14em;color:#D4A359;margin-bottom:6px;">BUY-SIDE INTELLIGENCE BRIEFING</div>
      <h1 style="margin:0 0 8px 0;font-size:20px;color:#FFFFFF;">美／台／韓科技供應鏈與總體經濟 每日戰略晨報</h1>
      <div style="font-size:12.5px;color:#C8C2B8;">
        報告日期：${escapeHtml(report.report_date)} (Asia/Taipei) ｜ 掃描 ${report.scanned_candidates} 則 → 剔除 ${report.noise_filtered_count} 則雜訊 → 入選 ${(report.items || []).length} 則
      </div>
    </div>
    <div style="background:#FFFFFF;border-left:1px solid #E4DED3;border-right:1px solid #E4DED3;padding:18px 24px;">
      <div style="display:inline-block;background:${regimeColor};color:#FFFFFF;font-size:12px;font-weight:700;padding:4px 11px;border-radius:4px;margin-bottom:10px;">
        今日總體風向球：${escapeHtml(report.regime_label)} (${escapeHtml(report.regime)})
      </div>
      <p style="margin:0;font-size:13.5px;line-height:1.75;color:#2E343B;">${escapeHtml(report.macro_weathervane)}</p>
    </div>
    <div style="padding:18px 0 6px 0;">${cards}</div>
    <div style="text-align:center;padding:16px 10px;font-size:12px;color:#6B6559;border-top:1px solid #DDD6C9;">
      <a href="${DASHBOARD_URL}" target="_blank" style="color:#14191F;font-weight:700;text-decoration:none;">開啟 GitHub Pages 情報終端 →</a>
      &nbsp;｜&nbsp;
      <a href="${DEFAULT_SHEET_URL}" target="_blank" style="color:#14191F;text-decoration:none;">開啟 Google Sheets 去重庫 →</a>
    </div>
  </div>
</body>
</html>`;
  }

  function renderEmailPreview() {
    const frame = $('#email-preview-frame');
    const report = getCurrentReport();
    if (!frame || !report) return;
    frame.srcdoc = buildEmailHtml(report);
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  /* ---- Live Gemini Scanner ---- */
  function appendLog(line) {
    const box = $('#scanner-log-box');
    if (!box) return;
    box.hidden = false;
    const ts = new Date().toLocaleTimeString('zh-TW', { hour12: false });
    box.textContent += `[${ts}] ${line}\n`;
    box.scrollTop = box.scrollHeight;
  }

  async function runLiveGeminiScan() {
    const keyInput = $('#gemini-api-key-input');
    const apiKey = (keyInput?.value || localStorage.getItem(STORAGE_KEYS.API_KEY) || '').trim();
    if (!apiKey) {
      showToast('請先填入您的 Gemini API Key');
      keyInput?.focus();
      return;
    }

    const model = $('#gemini-model-select')?.value || 'gemini-2.5-flash';
    const extraFocus = ($('#scanner-extra-focus')?.value || '').trim();
    const btn = $('#btn-run-live-scan');
    const statusEl = $('#scanner-status-text');
    const logBox = $('#scanner-log-box');

    if (logBox) logBox.textContent = '';
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = `正在呼叫 ${model} 聯網檢索中…`;

    try {
      const todayStr = getTaipeiDateStr(0);
      const yesterdayStr = getTaipeiDateStr(-1);
      appendLog(`1/4 鎖定台北時間日期：今日 ${todayStr}，強制檢索 after:${yesterdayStr}`);

      const activeKeywords = state.watchlist.filter((k) => k.enabled).map((k) => k.keyword);
      if (extraFocus) activeKeywords.unshift(extraFocus);

      let systemPrompt = '';
      try {
        systemPrompt = await fetch('./templates/SKILL.md').then((r) =>
          r.ok ? r.text() : ''
        );
      } catch (_) {
        systemPrompt = '';
      }
      if (!systemPrompt) {
        systemPrompt =
          '你是頂級買方機構（Buy-Side）首席財經情報分析師，請嚴格執行三層過濾漏斗與100分制信噪比評分（僅保留>=75分），輸出繁體中文合法JSON。';
      }

      const recentHeadlines = state.seenHistory
        .slice(0, 30)
        .map((h) => `- [${h.date}] ${h.headline}`)
        .join('\n');

      const userPrompt = [
        `今日台北日期：${todayStr}（強制僅檢索 after:${yesterdayStr} 過去 24 至 48 小時最新財經新聞，嚴禁使用舊聞）。`,
        '',
        '【追蹤關鍵字清單】',
        activeKeywords.map((k, i) => `${i + 1}. ${k}`).join('\n'),
        '',
        '【過去 7 日已發送歷史事件清單（同一事件無新增數據請直接剔除）】',
        recentHeadlines || '（無）',
        '',
        '請使用 Google Search Grounding 檢索 15 至 25 則最新新聞，執行三層過濾漏斗與 100 分制信噪比評分，僅保留 >= 75 分之前 5 至 8 則新聞，嚴格回傳單一合法 JSON 物件（繁體中文，勿附多餘說明）。',
      ].join('\n');

      appendLog(`2/4 呼叫 Gemini API (${model}) + Google Search Grounding（追蹤 ${activeKeywords.length} 組關鍵字）…`);

      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
        }),
      });

      if (!res.ok) {
        const errTxt = await res.text();
        throw new Error(`HTTP ${res.status}: ${errTxt.slice(0, 260)}`);
      }

      const payload = await res.json();
      const rawText = (payload.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join('\n');

      appendLog('3/4 解析結構化 JSON 並執行本地 URL 雜湊＋標題相似度去重…');
      const cleaned = rawText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start === -1 || end === -1) throw new Error('模型未回傳合法 JSON 區段');
      const parsed = JSON.parse(cleaned.slice(start, end + 1));

      const seenHashes = new Set(state.seenHistory.map((h) => h.url_hash));
      const seenHeadlines = state.seenHistory.map((h) => h.headline);
      const accepted = [];
      const newSeenRows = [];

      for (const item of parsed.items || []) {
        const score = Math.round(Number(item.score || 0));
        if (score < 75 || !item.headline) continue;
        const urlHash = await sha256Short(item.source_url || item.headline);
        if (seenHashes.has(urlHash)) continue;
        if (seenHeadlines.some((prev) => bigramJaccard(prev, item.headline) >= 0.55)) continue;

        seenHashes.add(urlHash);
        seenHeadlines.push(item.headline);

        const norm = {
          id: `${todayStr}-${urlHash.slice(0, 8)}`,
          score: Math.min(100, score),
          score_breakdown: item.score_breakdown || {
            specificity: 25,
            spillover: 24,
            surprise: 18,
            timeliness: 13,
          },
          category: item.category || 'AI與半導體',
          headline: item.headline,
          facts_only: item.facts_only || '',
          supply_chain_impact: item.supply_chain_impact || { US: '-', TW: '-', KR: '-' },
          contrarian_risk: item.contrarian_risk || '',
          captain_lens: item.captain_lens || '',
          source_name: item.source_name || '權威財經媒體',
          published_at: item.published_at || todayStr,
          source_url: item.source_url || DASHBOARD_URL,
          url_hash: urlHash,
        };
        accepted.push(norm);
        newSeenRows.push({
          date: todayStr,
          url_hash: urlHash,
          headline: norm.headline,
          score: norm.score,
          category: norm.category,
          source_url: norm.source_url,
        });
      }

      accepted.sort((a, b) => b.score - a.score);
      const liveReport = {
        report_date: `${todayStr} (即時)`,
        generated_at: new Date().toISOString(),
        regime: parsed.regime || 'Mixed-Cautious',
        regime_label: parsed.regime_label || '結構分化（謹慎）',
        macro_weathervane: parsed.macro_weathervane || '已完成即時聯網掃描。',
        scanned_candidates: Math.max(Number(parsed.scanned_candidates || 0), (parsed.items || []).length),
        noise_filtered_count: Math.max(
          0,
          Number(parsed.scanned_candidates || (parsed.items || []).length) - accepted.length
        ),
        filtered_count: accepted.length,
        items: accepted.slice(0, 8),
      };

      state.reports = [
        liveReport,
        ...state.reports.filter((r) => r.report_date !== liveReport.report_date),
      ];
      state.selectedDate = liveReport.report_date;
      state.seenHistory = [...newSeenRows, ...state.seenHistory];

      localStorage.setItem(STORAGE_KEYS.LOCAL_REPORTS, JSON.stringify([liveReport]));
      localStorage.setItem(STORAGE_KEYS.LOCAL_SEEN, JSON.stringify(newSeenRows));

      populateDateSelector();
      renderBriefing();
      renderSeenHistory();
      renderEmailPreview();

      appendLog(`4/4 完成！篩選保留 ${liveReport.items.length} 則高信噪比情報，已同步更新晨報視圖與 Gmail 預覽。`);
      if (statusEl) statusEl.textContent = `✅ 完成（入選 ${liveReport.items.length} 則）`;
      showToast(`即時掃描完成：入選 ${liveReport.items.length} 則高信噪比情報`);
    } catch (err) {
      appendLog(`❌ 掃描失敗：${err.message}`);
      if (statusEl) statusEl.textContent = '❌ 執行失敗，請檢查 API Key 或網路';
      showToast('Gemini 掃描失敗，請查看下方執行紀錄');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ---- Wire Event Listeners ---- */
  function wireEvents() {
    $$('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    $('#report-date-select')?.addEventListener('change', (e) => {
      state.selectedDate = e.target.value;
      renderBriefing();
      renderEmailPreview();
    });

    $$('.domain-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeDomain = btn.dataset.domain;
        $$('.domain-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderBriefing();
      });
    });

    $('#snr-threshold-range')?.addEventListener('input', (e) => {
      state.minScore = Number(e.target.value);
      $('#snr-threshold-value').textContent = String(state.minScore);
      renderBriefing();
    });

    $('#intel-search-input')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderBriefing();
    });

    $('#btn-export-md')?.addEventListener('click', () => {
      const rep = getCurrentReport();
      if (!rep) return;
      downloadFile(`finance-briefing-${rep.report_date}.md`, buildMarkdown(rep), 'text/markdown;charset=utf-8');
      showToast('已下載 Markdown 戰略晨報');
    });

    $('#btn-export-json')?.addEventListener('click', () => {
      const rep = getCurrentReport();
      if (!rep) return;
      downloadFile(
        `finance-briefing-${rep.report_date}.json`,
        JSON.stringify(rep, null, 2),
        'application/json;charset=utf-8'
      );
      showToast('已下載結構化 JSON 檔案');
    });

    $('#btn-preview-email-jump')?.addEventListener('click', () => {
      switchView('automation');
      $('#email-preview-shell')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    // API Key controls
    const savedKey = localStorage.getItem(STORAGE_KEYS.API_KEY);
    if (savedKey && $('#gemini-api-key-input')) {
      $('#gemini-api-key-input').value = savedKey;
    }

    $('#btn-save-api-key')?.addEventListener('click', () => {
      const val = ($('#gemini-api-key-input')?.value || '').trim();
      if (!val) return showToast('請先輸入有效的 Gemini API Key');
      localStorage.setItem(STORAGE_KEYS.API_KEY, val);
      showToast('已安全儲存 Gemini API Key 至本機瀏覽器');
    });

    $('#btn-clear-api-key')?.addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.API_KEY);
      if ($('#gemini-api-key-input')) $('#gemini-api-key-input').value = '';
      showToast('已清除本機儲存的 API Key');
    });

    $('#btn-run-live-scan')?.addEventListener('click', runLiveGeminiScan);

    $('#btn-open-gmail-draft')?.addEventListener('click', () => {
      const rep = getCurrentReport();
      if (!rep) return;
      const subject = `[AI 財經晨報] ${rep.report_date}｜${rep.regime_label}`;
      const body = buildMarkdown(rep).slice(0, 1800);
      const url = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(
        DEFAULT_RECIPIENT
      )}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      window.open(url, '_blank', 'noopener,noreferrer');
    });

    // Watchlist add & CSV export
    $('#watchlist-add-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const kw = ($('#new-keyword-input')?.value || '').trim();
      const domain = $('#new-keyword-domain')?.value || 'AI與半導體';
      const note = ($('#new-keyword-note')?.value || '').trim();
      if (!kw) return;
      state.watchlist.unshift({ keyword: kw, domain, enabled: true, note: note || '自訂追蹤主題' });
      saveWatchlist();
      renderWatchlist();
      $('#new-keyword-input').value = '';
      $('#new-keyword-note').value = '';
      showToast(`已新增追蹤關鍵字「${kw}」`);
    });

    $('#btn-export-watchlist-csv')?.addEventListener('click', () => {
      const rows = [['Keyword', 'Domain', 'Enabled', 'Notes']];
      state.watchlist.forEach((w) =>
        rows.push([w.keyword, w.domain, w.enabled ? 'TRUE' : 'FALSE', w.note || ''])
      );
      const csv =
        '\uFEFF' +
        rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
      downloadFile('Watchlist_Keywords.csv', csv, 'text/csv;charset=utf-8');
      showToast('已匯出 Watchlist_Keywords.csv（UTF-8 BOM）');
    });

    // Copy automation files directly from repository static assets
    $$('[data-copy-file]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const path = btn.dataset.copyFile;
        try {
          const text = await fetch(`./${path}`).then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.text();
          });
          await navigator.clipboard.writeText(text);
          showToast(`已複製 ${path} 完整程式碼！`);
        } catch (err) {
          showToast(`讀取 ${path} 失敗：${err.message}`);
        }
      });
    });

    $('#btn-copy-skill-prompt')?.addEventListener('click', async () => {
      try {
        const text = await fetch('./templates/SKILL.md').then((r) => r.text());
        await navigator.clipboard.writeText(text);
        showToast('已複製完整 SKILL.md 系統提示詞！');
      } catch (err) {
        showToast(`複製失敗：${err.message}`);
      }
    });

    // Email preview width & copy/download
    $('#btn-preview-desktop')?.addEventListener('click', () => {
      $('#email-preview-shell')?.classList.remove('is-mobile');
      $('#btn-preview-desktop')?.classList.add('is-active');
      $('#btn-preview-mobile')?.classList.remove('is-active');
    });

    $('#btn-preview-mobile')?.addEventListener('click', () => {
      $('#email-preview-shell')?.classList.add('is-mobile');
      $('#btn-preview-mobile')?.classList.add('is-active');
      $('#btn-preview-desktop')?.classList.remove('is-active');
    });

    $('#btn-copy-email-html')?.addEventListener('click', async () => {
      const rep = getCurrentReport();
      if (!rep) return;
      await navigator.clipboard.writeText(buildEmailHtml(rep));
      showToast('已複製完整 Gmail HTML 晨報程式碼');
    });

    $('#btn-download-email-html')?.addEventListener('click', () => {
      const rep = getCurrentReport();
      if (!rep) return;
      downloadFile(`gmail-briefing-${rep.report_date}.html`, buildEmailHtml(rep), 'text/html;charset=utf-8');
      showToast('已下載 Gmail HTML 晨報檔案');
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    wireEvents();
    loadInitialData().catch((err) => {
      console.error(err);
      const feed = $('#intel-feed');
      if (feed) {
        feed.innerHTML = `<div class="empty-state">載入情報資料失敗（${escapeHtml(err.message)}），請確認以 HTTP 伺服器開啟本頁。</div>`;
      }
    });
  });
})();
