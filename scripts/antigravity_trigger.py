#!/usr/bin/env python3
"""
Google AI Studio / Antigravity Cloud Sandbox 原生每日排程觸發器（選配進階方案）
用法：
  export GEMINI_API_KEY="your_api_key"
  python3 scripts/antigravity_trigger.py
"""
import os
import sys


def main() -> int:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("請先設定環境變數 GEMINI_API_KEY（取得位置：https://aistudio.google.com/app/api-keys）", file=sys.stderr)
        return 1

    try:
        from google import genai
    except ImportError:
        print("請先安裝套件：pip install google-genai", file=sys.stderr)
        return 1

    client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"})
    trigger = client.triggers.create(
        schedule="30 7 * * *",
        time_zone="Asia/Taipei",
        display_name="daily-finance-intel-agent",
        interaction={
            "agent": "antigravity-preview-09-2026",
            "input": (
                "讀取 /workspace/data/seen_news.json 取得過去 7 天已處理新聞清單。"
                "搜尋過去 24 小時美、台、韓半導體供應鏈、AI 資本支出與總經利率新聞，"
                "嚴格依照 .agent/skills/finance-news-filter/SKILL.md 評分（僅保留 >= 75 分），"
                "將新入選新聞更新至 /workspace/data/seen_news.json 與 /workspace/data/reports.json，"
                "並產出今日戰略晨報 Markdown 存至 /workspace/reports/。"
            ),
            "environment": {
                "type": "remote",
                "network": {
                    "allowlist": [
                        {"domain": "www.google.com"},
                        {"domain": "news.google.com"},
                    ]
                },
            },
        },
    )
    print(f"✅ 雲端排程已建立，Trigger ID: {trigger.id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
