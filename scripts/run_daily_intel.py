#!/usr/bin/env python3
"""
Buy-Side US/TW/KR Tech & Macro Finance Intelligence Daily Engine
================================================================
Zero external dependencies (pure Python 3.12 stdlib) for instant GitHub Actions runs.

Features:
  - Dynamic Asia/Taipei (UTC+8) date injection (`after:YYYY-MM-DD`) to prevent stale-news hallucination
  - Gemini API (`gemini-2.5-flash` -> `gemini-2.5-pro` fallback) with Google Search Grounding
  - 3-Layer Absolute Filter Funnel & >=75 SNR score validation
  - 7-day rolling SHA-256 URL-hash + character-bigram Jaccard deduplication (`data/seen_news.json`)
  - Updates `data/reports.json` (feeding GitHub Pages live terminal) + writes `reports/YYYY-MM-DD.md`
  - Sends institutional-grade HTML Morning Briefing to Gmail via SMTP (`GMAIL_USER` + `GMAIL_APP_PASSWORD`)
  - `--self-test` mode for deterministic offline verification prior to deployment
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html
import json
import os
import re
import smtplib
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any, Dict, List, Tuple

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
REPORTS_DIR = ROOT / "reports"
REPORTS_JSON = DATA_DIR / "reports.json"
SEEN_JSON = DATA_DIR / "seen_news.json"
WATCHLIST_JSON = DATA_DIR / "watchlist.json"
SKILL_MD = ROOT / ".agent" / "skills" / "finance-news-filter" / "SKILL.md"

TAIPEI_TZ = dt.timezone(dt.timedelta(hours=8))
MIN_SNR_SCORE = 75
MAX_ITEMS = 8
DEDUP_LOOKBACK_DAYS = 7
SIMILARITY_THRESHOLD = 0.55
DASHBOARD_URL = "https://lohastaiwan.github.io/finance-intel-agent/"
SHEET_URL = "https://docs.google.com/spreadsheets/d/1g2tC5_TUu1tlGyZzk0jQ3WuAvZNfNciTmAQ1h-3qlfU/edit"


def sha256_short(text: str) -> str:
    return hashlib.sha256(text.strip().encode("utf-8")).hexdigest()[:16]


def bigram_jaccard(a: str, b: str) -> float:
    clean_a = re.sub(r"\s+", "", a or "").lower()
    clean_b = re.sub(r"\s+", "", b or "").lower()
    if not clean_a or not clean_b:
        return 0.0
    if clean_a == clean_b:
        return 1.0
    set_a = {clean_a[i : i + 2] for i in range(len(clean_a) - 1)}
    set_b = {clean_b[i : i + 2] for i in range(len(clean_b) - 1)}
    if not set_a or not set_b:
        return 0.0
    return len(set_a & set_b) / len(set_a | set_b)


def load_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def save_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_system_instruction() -> str:
    if SKILL_MD.exists():
        raw = SKILL_MD.read_text(encoding="utf-8")
        # Strip YAML frontmatter
        if raw.startswith("---"):
            parts = raw.split("---", 2)
            if len(parts) == 3:
                return parts[2].strip()
        return raw.strip()
    return "你是頂級買方機構（Buy-Side）首席財經情報分析師，請嚴格篩選過去24小時美台韓科技與總經高信噪比情報並以繁體中文輸出合法JSON。"


def prune_seen(seen_entries: List[Dict[str, Any]], today: dt.date) -> List[Dict[str, Any]]:
    cutoff = today - dt.timedelta(days=DEDUP_LOOKBACK_DAYS)
    kept = []
    for entry in seen_entries:
        try:
            d = dt.date.fromisoformat(str(entry.get("date", ""))[:10])
            if d >= cutoff:
                kept.append(entry)
        except ValueError:
            kept.append(entry)
    return kept


def build_user_prompt(
    today_str: str,
    yesterday_str: str,
    keywords: List[str],
    seen_entries: List[Dict[str, Any]],
) -> str:
    recent_lines = "\n".join(
        f"- [{e.get('date', '')}] {e.get('headline', '')}" for e in seen_entries[-40:]
    ) or "（尚無近期紀錄）"
    kw_lines = "\n".join(f"{i + 1}. {kw}" for i, kw in enumerate(keywords))
    return (
        f"今日台北日期：{today_str}（強制僅檢索 after:{yesterday_str} 過去 24 至 48 小時內發布之最新財經新聞，嚴禁使用舊聞）。\n\n"
        f"【追蹤關鍵字清單 Watchlist_Keywords】\n{kw_lines}\n\n"
        f"【過去 7 日已發送歷史事件清單（同一事件無新增數據請直接丟棄）】\n{recent_lines}\n\n"
        "請使用 Google Search Grounding 檢索上述主題 15–25 則最新新聞，執行三層過濾漏斗與 100 分制信噪比評分，"
        "僅保留 >= 75 分的前 5 至 8 則新聞，嚴格只輸出單一合法 JSON 物件（繁體中文，勿附額外說明）。"
    )


def extract_json_object(raw_text: str) -> Dict[str, Any]:
    cleaned = re.sub(r"```json\s*", "", raw_text, flags=re.IGNORECASE)
    cleaned = cleaned.replace("```", "").strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end == -1 or end <= start:
        raise ValueError("Model output does not contain a valid JSON object.")
    return json.loads(cleaned[start : end + 1])


def call_gemini(api_key: str, system_instruction: str, user_prompt: str) -> Dict[str, Any]:
    models = ["gemini-2.5-flash", "gemini-2.5-pro"]
    last_error: Exception | None = None

    for model in models:
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{model}:generateContent?key={urllib.parse.quote(api_key)}"
        )
        payload = {
            "system_instruction": {"parts": [{"text": system_instruction}]},
            "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            "tools": [{"google_search": {}}],
            "generationConfig": {"temperature": 0.2, "maxOutputTokens": 8192},
        }
        data = json.dumps(payload).encode("utf-8")

        for attempt in range(1, 4):
            req = urllib.request.Request(
                url,
                data=data,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=90) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                candidates = body.get("candidates") or []
                parts = candidates[0]["content"]["parts"] if candidates else []
                text = "\n".join(p.get("text", "") for p in parts)
                return extract_json_object(text)
            except (urllib.error.URLError, urllib.error.HTTPError, KeyError, ValueError, TimeoutError) as exc:
                last_error = exc
                print(f"[WARN] {model} attempt {attempt} failed: {exc}", file=sys.stderr)
                if attempt < 3:
                    time.sleep(2 ** attempt)

    raise RuntimeError(f"All Gemini API calls failed: {last_error}")


def validate_and_deduplicate(
    raw_report: Dict[str, Any],
    seen_entries: List[Dict[str, Any]],
    today_str: str,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    seen_hashes = {str(e.get("url_hash", "")) for e in seen_entries if e.get("url_hash")}
    seen_headlines = [str(e.get("headline", "")) for e in seen_entries if e.get("headline")]

    raw_items = raw_report.get("items") or []
    accepted: List[Dict[str, Any]] = []
    new_seen: List[Dict[str, Any]] = []

    for item in raw_items:
        score = int(round(float(item.get("score", 0))))
        if score < MIN_SNR_SCORE:
            continue
        headline = str(item.get("headline", "")).strip()
        source_url = str(item.get("source_url", "")).strip()
        if not headline:
            continue

        url_hash = sha256_short(source_url or headline)
        if url_hash in seen_hashes:
            continue
        if any(bigram_jaccard(prev, headline) >= SIMILARITY_THRESHOLD for prev in seen_headlines):
            continue

        seen_hashes.add(url_hash)
        seen_headlines.append(headline)

        breakdown = item.get("score_breakdown") or {}
        impact = item.get("supply_chain_impact") or {}
        normalized = {
            "id": f"{today_str}-{url_hash[:8]}",
            "score": min(100, score),
            "score_breakdown": {
                "specificity": int(breakdown.get("specificity", 0)),
                "spillover": int(breakdown.get("spillover", 0)),
                "surprise": int(breakdown.get("surprise", 0)),
                "timeliness": int(breakdown.get("timeliness", 0)),
            },
            "category": str(item.get("category", "AI與半導體")).strip(),
            "headline": headline,
            "facts_only": str(item.get("facts_only", "")).strip(),
            "supply_chain_impact": {
                "US": str(impact.get("US", "未揭露")).strip(),
                "US_bias": str(impact.get("US_bias", "neutral")).strip(),
                "TW": str(impact.get("TW", "未揭露")).strip(),
                "TW_bias": str(impact.get("TW_bias", "neutral")).strip(),
                "KR": str(impact.get("KR", "未揭露")).strip(),
                "KR_bias": str(impact.get("KR_bias", "neutral")).strip(),
            },
            "contrarian_risk": str(item.get("contrarian_risk", "")).strip(),
            "captain_lens": str(item.get("captain_lens", "")).strip(),
            "source_name": str(item.get("source_name", "權威財經媒體")).strip(),
            "published_at": str(item.get("published_at", today_str)).strip(),
            "source_url": source_url or DASHBOARD_URL,
            "url_hash": url_hash,
        }
        accepted.append(normalized)
        new_seen.append(
            {
                "date": today_str,
                "url_hash": url_hash,
                "headline": headline,
                "score": normalized["score"],
                "category": normalized["category"],
                "source_url": normalized["source_url"],
            }
        )

    accepted.sort(key=lambda x: x["score"], reverse=True)
    final_items = accepted[:MAX_ITEMS]
    final_hashes = {x["url_hash"] for x in final_items}
    new_seen = [s for s in new_seen if s["url_hash"] in final_hashes]

    scanned = max(int(raw_report.get("scanned_candidates", 0)), len(raw_items))
    report = {
        "report_date": str(raw_report.get("report_date") or today_str),
        "generated_at": dt.datetime.now(TAIPEI_TZ).isoformat(timespec="seconds"),
        "regime": str(raw_report.get("regime") or "Mixed-Cautious"),
        "regime_label": str(raw_report.get("regime_label") or "結構分化（謹慎）"),
        "macro_weathervane": str(
            raw_report.get("macro_weathervane")
            or "今日已完成美、台、韓科技供應鏈與總經高信噪比情報篩選。"
        ).strip(),
        "scanned_candidates": scanned,
        "noise_filtered_count": max(0, scanned - len(final_items)),
        "filtered_count": len(final_items),
        "items": final_items,
    }
    return report, new_seen


def render_markdown(report: Dict[str, Any]) -> str:
    lines = [
        f"# Buy-Side 財經戰略晨報｜{report['report_date']}",
        "",
        f"> **今日總體風向球**：`{report['regime_label']} ({report['regime']})`  ",
        f"> {report['macro_weathervane']}",
        "",
        f"- 掃描候選：{report['scanned_candidates']} 則｜剔除雜訊：{report['noise_filtered_count']} 則｜入選情報：{report['filtered_count']} 則（SNR ≥ {MIN_SNR_SCORE}）",
        "",
        "---",
        "",
    ]
    for idx, item in enumerate(report["items"], start=1):
        imp = item["supply_chain_impact"]
        lines.extend(
            [
                f"## {idx}. [{item['score']} 分｜{item['category']}] {item['headline']}",
                "",
                f"- **【客觀事實】** {item['facts_only']}",
                f"- **【美股傳導 US】** {imp['US']}",
                f"- **【台股傳導 TW】** {imp['TW']}",
                f"- **【韓股傳導 KR】** {imp['KR']}",
                f"- **【紅隊反方風險】** {item['contrarian_risk']}",
            ]
        )
        if item.get("captain_lens"):
            lines.append(f"- **【艦長視角補充】** {item['captain_lens']}")
        lines.append(
            f"- **【溯源查證】** {item['source_name']} ({item['published_at']}) — {item['source_url']} (`{item['url_hash']}`)"
        )
        lines.append("")
    return "\n".join(lines)


def render_email_html(report: Dict[str, Any]) -> str:
    esc = html.escape
    regime = report.get("regime", "Mixed-Cautious")
    regime_color = "#1B4332" if regime == "Risk-On" else "#9B2226" if regime == "Risk-Off" else "#8A5A12"

    cards = []
    for idx, item in enumerate(report.get("items", []), start=1):
        imp = item.get("supply_chain_impact", {})
        captain_block = (
            f'<div style="background:#FBF7EC;border-left:3px solid #B07D2B;padding:10px 14px;font-size:13px;line-height:1.6;color:#5A4014;margin-bottom:10px;">'
            f"<strong>【艦長視角補充】</strong>{esc(item['captain_lens'])}</div>"
            if item.get("captain_lens")
            else ""
        )
        cards.append(
            f"""
            <div style="background:#FFFFFF;border:1px solid #E4DED3;border-radius:8px;padding:20px 22px;margin-bottom:16px;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.05em;color:#6B6559;margin-bottom:8px;">
                #{idx} · {esc(item['category'])} · {esc(item.get('published_at', ''))}
                <span style="float:right;background:#14191F;color:#E6C27A;font-family:monospace;padding:2px 9px;border-radius:999px;">SNR {item['score']}</span>
              </div>
              <h3 style="margin:0 0 10px 0;font-size:17px;line-height:1.45;color:#14191F;">{esc(item['headline'])}</h3>
              <p style="margin:0 0 12px 0;font-size:14px;line-height:1.7;color:#2E343B;"><strong>【客觀事實】</strong>{esc(item['facts_only'])}</p>
              <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#F7F5F0;border-radius:6px;margin-bottom:12px;">
                <tr><td style="padding:9px 12px;font-size:13px;border-bottom:1px solid #E6E1D6;"><strong>US 美股：</strong>{esc(imp.get('US', ''))}</td></tr>
                <tr><td style="padding:9px 12px;font-size:13px;border-bottom:1px solid #E6E1D6;"><strong>TW 台股：</strong>{esc(imp.get('TW', ''))}</td></tr>
                <tr><td style="padding:9px 12px;font-size:13px;"><strong>KR 韓股：</strong>{esc(imp.get('KR', ''))}</td></tr>
              </table>
              <div style="background:#FDF3F2;border-left:3px solid #9B2226;padding:10px 14px;font-size:13px;line-height:1.6;color:#5B1518;margin-bottom:10px;">
                <strong>【紅隊反方風險】</strong>{esc(item['contrarian_risk'])}
              </div>
              {captain_block}
              <div style="font-size:12px;color:#6B6559;">
                來源：{esc(item['source_name'])} · <a href="{esc(item['source_url'])}" style="color:#1B4332;">查證原始連結 →</a>
              </div>
            </div>
            """
        )

    cards_html = "\n".join(cards) or (
        '<div style="background:#FFFFFF;padding:24px;border-radius:8px;text-align:center;color:#6B6559;">'
        "今日無新增達 75 分信噪比門檻之結構性情報。</div>"
    )

    return f"""<!DOCTYPE html>
<html lang="zh-Hant">
<body style="margin:0;padding:0;background:#F3EFE8;font-family:-apple-system,BlinkMacSystemFont,'Noto Sans TC','Segoe UI',sans-serif;">
  <div style="max-width:680px;margin:24px auto;padding:0 16px;">
    <div style="background:#14191F;color:#F7F5F0;padding:24px 28px;border-radius:10px 10px 0 0;">
      <div style="font-size:11px;letter-spacing:0.14em;color:#D4A359;margin-bottom:6px;">BUY-SIDE INTELLIGENCE BRIEFING · GITHUB ACTIONS AUTO-DISPATCH</div>
      <h1 style="margin:0 0 8px 0;font-size:21px;color:#FFFFFF;">美／台／韓科技供應鏈與總體經濟 每日戰略晨報</h1>
      <div style="font-size:13px;color:#C8C2B8;">
        報告日期：{esc(report['report_date'])} (Asia/Taipei) ｜ 掃描 {report['scanned_candidates']} 則 → 剔除 {report['noise_filtered_count']} 則雜訊 → 保留 {report['filtered_count']} 則
      </div>
    </div>
    <div style="background:#FFFFFF;border-left:1px solid #E4DED3;border-right:1px solid #E4DED3;padding:20px 26px;">
      <div style="display:inline-block;background:{regime_color};color:#FFFFFF;font-size:12px;font-weight:700;padding:4px 12px;border-radius:4px;margin-bottom:10px;">
        今日總體風向球：{esc(report['regime_label'])} ({esc(regime)})
      </div>
      <p style="margin:0;font-size:14px;line-height:1.75;color:#2E343B;">{esc(report['macro_weathervane'])}</p>
    </div>
    <div style="padding:20px 0 8px 0;">{cards_html}</div>
    <div style="text-align:center;padding:18px 12px;font-size:12px;color:#6B6559;border-top:1px solid #DDD6C9;">
      <a href="{DASHBOARD_URL}" style="color:#14191F;font-weight:700;text-decoration:none;">開啟 GitHub Pages 情報終端 →</a>
      &nbsp;｜&nbsp;
      <a href="{SHEET_URL}" style="color:#14191F;text-decoration:none;">開啟 Google Sheets 去重庫 →</a>
    </div>
  </div>
</body>
</html>"""


def send_gmail_smtp(report: Dict[str, Any]) -> bool:
    gmail_user = os.getenv("GMAIL_USER", "").strip()
    gmail_app_password = os.getenv("GMAIL_APP_PASSWORD", "").strip()
    recipient = os.getenv("RECIPIENT_EMAIL", gmail_user or "lohas007@gmail.com").strip()

    if not gmail_user or not gmail_app_password:
        print("[INFO] GMAIL_USER or GMAIL_APP_PASSWORD not set; skipping SMTP dispatch.")
        return False

    msg = MIMEMultipart("alternative")
    msg["Subject"] = (
        f"[AI 財經晨報] {report['report_date']}｜{report['regime_label']}"
        f"（入選 {report['filtered_count']} 則）"
    )
    msg["From"] = f"Buy-Side AI 財經情報官 <{gmail_user}>"
    msg["To"] = recipient

    msg.attach(MIMEText(render_markdown(report), "plain", "utf-8"))
    msg.attach(MIMEText(render_email_html(report), "html", "utf-8"))

    context = ssl.create_default_context()
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=context, timeout=30) as server:
        server.login(gmail_user, gmail_app_password)
        server.sendmail(gmail_user, [recipient], msg.as_string())

    print(f"[OK] Morning briefing email sent to {recipient}")
    return True


def run_self_test() -> int:
    print("[SELF-TEST] Running deterministic verification suite...")
    assert sha256_short("https://example.com/a") == sha256_short(" https://example.com/a ")
    assert bigram_jaccard("台積電CoWoS產能擴張", "台積電CoWoS產能擴張計畫") > 0.7
    assert bigram_jaccard("台積電CoWoS產能擴張", "聯準會維持利率不變") < 0.2

    sample_seen = [
        {
            "date": "2026-12-27",
            "url_hash": sha256_short("https://dup.example/1"),
            "headline": "已發送舊聞：某廠簽署無金額MOU",
        }
    ]
    sample_raw = {
        "report_date": "2026-12-28",
        "regime": "Mixed-Cautious",
        "regime_label": "結構分化（謹慎）",
        "macro_weathervane": "測試風向球摘要。",
        "scanned_candidates": 18,
        "items": [
            {
                "score": 68,
                "category": "AI與半導體",
                "headline": "低於門檻雜訊應被剔除",
                "facts_only": "股價單日漲5%",
                "source_url": "https://noise.example/low",
            },
            {
                "score": 90,
                "category": "AI與半導體",
                "headline": "重複URL應被剔除",
                "facts_only": "重複連結",
                "source_url": "https://dup.example/1",
            },
            {
                "score": 88,
                "score_breakdown": {"specificity": 27, "spillover": 26, "surprise": 21, "timeliness": 14},
                "category": "AI與半導體",
                "headline": "SK海力士啟動HBM4E量產",
                "facts_only": "2026年12月27日宣布量產。",
                "supply_chain_impact": {
                    "US": "NVDA 利多",
                    "US_bias": "positive",
                    "TW": "台積電利多",
                    "TW_bias": "positive",
                    "KR": "SK海力士利多",
                    "KR_bias": "positive",
                },
                "contrarian_risk": "成本偏高。",
                "captain_lens": "關注折舊與良率。",
                "source_name": "SK hynix",
                "published_at": "2026-12-27",
                "source_url": "https://news.skhynix.com/en/mass-production-hbm4e/",
            },
        ],
    }

    report, new_seen = validate_and_deduplicate(sample_raw, sample_seen, "2026-12-28")
    assert report["filtered_count"] == 1, f"Expected 1 item, got {report['filtered_count']}"
    assert len(new_seen) == 1
    md = render_markdown(report)
    html_out = render_email_html(report)
    assert "SK海力士啟動HBM4E量產" in md and "SNR 88" in html_out
    assert "低於門檻雜訊" not in html_out and "重複URL" not in html_out
    print("[SELF-TEST] All assertions passed (dedup, threshold>=75, markdown, HTML email).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Buy-Side Finance Intel Daily Pipeline")
    parser.add_argument("--self-test", action="store_true", help="Run offline unit verification")
    parser.add_argument("--dry-run", action="store_true", help="Run Gemini scan without writing files or emailing")
    args = parser.parse_args()

    if args.self_test:
        return run_self_test()

    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[ERROR] GEMINI_API_KEY environment variable is required.", file=sys.stderr)
        return 1

    now_taipei = dt.datetime.now(TAIPEI_TZ)
    today = now_taipei.date()
    today_str = today.isoformat()
    yesterday_str = (today - dt.timedelta(days=1)).isoformat()

    watchlist_data = load_json(WATCHLIST_JSON, {"keywords": []})
    keywords = [
        k["keyword"]
        for k in watchlist_data.get("keywords", [])
        if k.get("enabled", True) and k.get("keyword")
    ] or ["台積電 CoWoS", "HBM4E", "CSP AI CapEx", "Fed 10年期美債殖利率", "美國晶片出口管制"]

    seen_entries = prune_seen(load_json(SEEN_JSON, []), today)
    system_instruction = load_system_instruction()
    user_prompt = build_user_prompt(today_str, yesterday_str, keywords, seen_entries)

    print(f"[RUN] Date={today_str} | Keywords={len(keywords)} | ActiveSeen={len(seen_entries)}")
    raw_report = call_gemini(api_key, system_instruction, user_prompt)
    report, new_seen = validate_and_deduplicate(raw_report, seen_entries, today_str)

    if args.dry_run:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    # Update reports.json (prepend or replace same date, keep last 30 days)
    archive = load_json(REPORTS_JSON, {"updated_at": "", "reports": []})
    existing_reports = [
        r for r in archive.get("reports", []) if r.get("report_date") != report["report_date"]
    ]
    archive["updated_at"] = report["generated_at"]
    archive["reports"] = [report] + existing_reports[:29]
    save_json(REPORTS_JSON, archive)

    # Update seen_news.json
    save_json(SEEN_JSON, seen_entries + new_seen)

    # Write daily Markdown archive
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    (REPORTS_DIR / f"{today_str}.md").write_text(render_markdown(report), encoding="utf-8")

    # Dispatch Gmail briefing if SMTP credentials are configured
    send_gmail_smtp(report)
    print(f"[DONE] Saved report ({report['filtered_count']} items) for {today_str}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
