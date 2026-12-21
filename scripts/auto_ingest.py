#!/usr/bin/env python3
"""
Unattended, 0-cost Auto-Ingestor for Camp-compare (runs in GitHub Actions).
Triggered on-demand by Cloudflare Worker's 5-minute Cron ONLY when pending submissions exist.

Flow:
  1. Fetch pending requests from camp-compare-api (/api/requests?status=pending).
  2. For each request, gather Bing zh-TW search context and query Google AI Studio Free Tier
     Gemini API (gemini-4-helium -> gemini-3.5-flash-lite -> gemini-flash-lite-latest)
     using free url_context (with plain JSON fallback) to research verified campsite features,
     booking platform & URL, booking guide, rules, elevation, and pricing.
  3. Download & magic-byte verify real campsite photo (with custom topographic SVG fallback).
  4. Generate custom elevation & terrain SVG card (make_info_svg).
  5. Save research/<id>.json, prepend into site/data/camps.json & site/data/camps.js,
     and bump cache-busters in site/index.html & site/add.html.
  6. Optionally sync 32-column table to Google Sheet tab '營地總表' via Apps Script webhook.
  7. After git push succeeds, `mark-done-batch` marks processed requests as `done` in Worker KV.
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SCRIPT_DIR)
sys.path.insert(0, SCRIPT_DIR)

import sync as sync_mod
from generate_assets_and_data import download_verified_image, make_info_svg

RESEARCH_DIR = os.path.join(ROOT, "research")
IMG_DIR = os.path.join(ROOT, "site", "images")
DATA_JSON = os.path.join(ROOT, "site", "data", "camps.json")
DATA_JS = os.path.join(ROOT, "site", "data", "camps.js")
INDEX_HTML = os.path.join(ROOT, "site", "index.html")
ADD_HTML = os.path.join(ROOT, "site", "add.html")

CANONICAL_FEATURE_TAGS = [
    "原始森林",
    "森林區",
    "有展望",
    "落羽松",
    "櫻花",
    "楓葉",
    "階梯狀",
    "獨立包區",
    "定時開放",
    "需搶位",
    "溪流戲水",
    "人車分離",
    "螢火蟲",
    "高海拔避暑",
    "平緩好開",
    "免裝備",
]

JUNK_IMG_RE = re.compile(
    r"ic-logo-full|web_default_share_img|favicon|logo\.(?:png|svg)|blank\.gif|spacer|1x1|default_avatar",
    re.I,
)


def now_tw():
    return datetime.now(timezone(timedelta(hours=8)))


def slugify_id(raw_slug, fallback_name=""):
    raw = str(raw_slug or fallback_name or "").lower()
    raw = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")
    if len(raw) < 3:
        raw = f"camp-{int(datetime.now().timestamp())}"
    return raw[:48]


def to_int(val):
    if val is None or val == "" or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return int(round(val))
    m = re.search(r"\d+(?:,\d{3})*", str(val))
    if not m:
        return None
    return int(m.group(0).replace(",", ""))


def extract_json_object(text):
    text = (text or "").strip()
    fence = re.search(r"```(?:json)?\s*(\{[\s\S]*\})\s*```", text)
    if fence:
        text = fence.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            text = text[start : end + 1]
    return json.loads(text)


def fetch_bing_tw_context(query, limit=5):
    try:
        u = "https://www.bing.com/search?format=rss&mkt=zh-TW&setlang=zh-Hant&q=" + urllib.parse.quote(query)
        req = urllib.request.Request(u, headers={"User-Agent": "camp-compare-bot/1.0"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            raw = resp.read(80000)
        import xml.etree.ElementTree as ET

        root = ET.fromstring(raw)
        out = []
        for item in root.findall(".//item")[:limit]:
            title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            desc = (item.findtext("description") or "").strip()
            if title or desc:
                out.append(f"- {title}\n  URL: {link}\n  摘要: {desc[:260]}")
        return "\n".join(out)
    except Exception as e:
        print(f"  [warn] Bing RSS lookup skipped: {e}")
        return ""


def call_gemini_research(req_item):
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Missing GEMINI_API_KEY environment variable")

    preferred = os.environ.get("GEMINI_MODEL", "gemini-4-helium").strip()
    models = [preferred]
    for fb in ("gemini-4-helium", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"):
        if fb not in models:
            models.append(fb)

    camp_hint = (req_item.get("camp_name_hint") or req_item.get("official_title") or "").strip()
    region_hint = (req_item.get("region_hint") or "").strip()
    search_hint = " ".join(p for p in [camp_hint, region_hint] if p).strip() or (req_item.get("official_url") or "")
    search_hint = re.sub(r"[|>].*$", "", search_hint).strip()[:80]

    tw_ctx_1 = fetch_bing_tw_context(f"{search_hint} 露營區 訂位 營規 守則 海拔 價位", limit=5)
    tw_ctx_2 = fetch_bing_tw_context(f"{search_hint} 露營區 特色 落羽松 櫻花 森林 包區 夜衝", limit=4)
    web_context = "\n".join(x for x in [tw_ctx_1, tw_ctx_2] if x) or "（無額外檢索摘要，請直接讀取營地連結與台灣露營區資訊）"

    feature_hints = ", ".join(req_item.get("feature_hints") or []) or "無"

    prompt = f"""你是台灣露營區資訊查證專家。請讀取以下營地連結與台灣網路檢索摘要，整理該露營區的「營地特色、訂位方式與連結、營區訂位介紹與公告守則」，並只輸出單一合法 JSON 物件（不要任何額外文字）：

【待查證營地申請】
- 營地連結：{req_item.get('official_url', '')}
- 偵測標題／名稱提示：{camp_hint or '未知'}
- 縣市鄉鎮提示：{region_hint or '未知'}
- 來源平台：{req_item.get('platform') or req_item.get('host') or '未知'}
- 推薦人勾選特色：{feature_hints}
- 推薦人訂位提醒：{req_item.get('booking_note') or '無'}
- 推薦人亮點筆記：{req_item.get('pros') or '無'}
- 推薦人注意事項：{req_item.get('cons') or '無'}
- 推薦人：{req_item.get('submitter') or '露友'}

【台灣網路檢索參考摘要（可透過 url_context 讀取相關連結）】
{web_context}

【嚴格規定】
1. 嚴禁捏造海拔、電話、訂位網址或營區規定；若查不到確切數字請填 null。
2. feature_tags 只能從以下 15 個標準標籤中挑選符合的項目（至少 2 項）：
   {json.dumps(CANONICAL_FEATURE_TAGS, ensure_ascii=False)}
3. booking_platform 只能是以下之一：愛露營、露營樂、官網線上、FB／Line私訊、電話預約、開心露營、其他。
4. booking_difficulty_code 只能是：
   - "hot"（超搶位／需秒殺搶訂）
   - "moderate"（熱門／建議提早訂）
   - "easy"（相對好訂）
   - "check"（停業／試營運／需先確認）
5. status_code 只能是 "active"（營業中）、"check"（需確認）、"paused"（暫停營業）。
6. 必須盡量詳實整理 booking_guide（開放訂位規則、包區門檻、訂金與取消規則）與 camp_rules（進退場時間、夜衝規定、門禁管制音量、寵物規定、禁用高耗電電器等）。
7. official_photo_url 請優先填入該營地清晰實景圖 HTTPS 網址（如找不到可留 ""，系統會使用申請頁偵測圖或地形卡）。

【必須輸出的 JSON 欄位結構】
{{
  "id": "english-kebab-slug",
  "name": "營地正式名稱",
  "county": "縣市（例如：新竹縣、苗栗縣、南投縣、桃園市、台中市、宜蘭縣）",
  "district": "鄉鎮市區（例如：五峰鄉、泰安鄉）",
  "address": "地址或衛星導航地標",
  "elevation_m": 950,
  "status": "營業中",
  "status_code": "active",
  "rating": "",
  "feature_tags": ["森林區", "獨立包區"],
  "feature_summary": "一句話精華特色總結（40字內）",
  "tree_landscape": "林相與景觀特色（例如：原始杉木林、落羽松、雲海展望、櫻花季）",
  "terrain_layout": "地形與分區規劃（例如：階梯狀分層、獨門獨院獨立包區）",
  "ground_surface": "地面鋪面（例如：草地、碎石、雨棚、棧板）",
  "parking_mode": "車輛停放方式（例如：人車分離、車停帳邊）",
  "is_car_separated": false,
  "has_private_zones": true,
  "is_hard_to_book": false,
  "booking_difficulty": "🟢 相對好訂",
  "booking_difficulty_code": "easy",
  "recommended_zones": "推薦區域或獨立包區名稱與帳數",
  "price_min": 1000,
  "price_max": 1200,
  "price_short": "NT$1,000–1,200／帳",
  "price_detail": "各區帳位費、包區費與額外人數費說明",
  "night_camp_price": "夜衝費用與入場時間（或寫無夜衝）",
  "large_tent_note": "營位尺寸與大帳／客廳帳容納提醒",
  "booking_platform": "愛露營",
  "booking_method": "訂位方式摘要",
  "booking_url": "實際訂位頁網址",
  "booking_contact": "聯絡電話、LINE ID 或粉專名稱",
  "booking_guide": "營區訂位介紹：開放訂位時間、包區條件、退改與天候延期規定",
  "checkin_checkout": "進場與拔營離場時間",
  "quiet_hours": "夜間門禁與音量管制時間",
  "pet_policy": "寵物規定（是否可攜帶、需牽繩／禁入室內等）",
  "facilities": "衛浴、冰箱、飲水機、吹風機、戲水池等營區設施",
  "camp_rules": "營區公告守則重點（電器瓦數限制、禁唱卡拉OK、垃圾分類、訪客規定等）",
  "rules_url": "營規／訂位須知連結（無則留空）",
  "road_access": "路況與好開程度提醒",
  "intro_url": "營區介紹或官方粉專連結",
  "notes": "綜合評析與適合對象建議",
  "official_photo_url": "",
  "fallback_photo_urls": []
}}"""

    body_with_url = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "tools": [{"url_context": {}}],
        "generationConfig": {"temperature": 0.1},
    }
    body_plain = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.1, "responseMimeType": "application/json"},
    }

    last_err = None
    for model in models:
        endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        for mode, payload in (("url_context", body_with_url), ("plain_json", body_plain)):
            req = urllib.request.Request(
                endpoint,
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "x-goog-api-key": api_key,
                    "User-Agent": "camp-compare-auto-ingest/1.0",
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=90) as resp:
                    res = json.loads(resp.read().decode("utf-8"))
                cand = (res.get("candidates") or [{}])[0]
                parts = (cand.get("content") or {}).get("parts") or []
                text = "\n".join(p.get("text", "") for p in parts if isinstance(p, dict) and p.get("text"))
                if not text.strip():
                    raise RuntimeError(f"Empty Gemini response ({model}/{mode})")
                parsed = extract_json_object(text)
                print(f"  [ok] Gemini research succeeded via {model} ({mode})")
                return parsed, model
            except urllib.error.HTTPError as e:
                body_err = e.read().decode("utf-8", errors="replace")[:300]
                last_err = f"HTTP {e.code} ({model}/{mode}): {body_err}"
                print(f"  [warn] {last_err}")
                if e.code in (400, 404, 429):
                    continue
            except Exception as e:
                last_err = f"{model}/{mode}: {e}"
                print(f"  [warn] {last_err}")
                continue
    raise RuntimeError(f"All Gemini models failed: {last_err}")


def elevation_band_label(elev):
    if not isinstance(elev, (int, float)):
        return "待查海拔"
    if elev >= 1000:
        return f"高海拔（{int(elev)}m）"
    if elev >= 600:
        return f"中高海拔（{int(elev)}m）"
    if elev >= 300:
        return f"中低海拔（{int(elev)}m）"
    return f"低海拔（{int(elev)}m）"


def normalize_camp_record(raw, req_item, existing_ids):
    base_id = slugify_id(raw.get("id"), req_item.get("camp_name_hint") or raw.get("name"))
    cid = base_id
    suffix = 2
    while cid in existing_ids:
        cid = f"{base_id}-{suffix}"
        suffix += 1

    name = str(raw.get("name") or req_item.get("camp_name_hint") or req_item.get("official_title") or cid).strip()
    county = str(raw.get("county") or "").strip() or "台灣"
    district = str(raw.get("district") or "").strip()
    region_label = f"{county.replace('縣', '').replace('市', '')}・{district}" if district else county

    elev = to_int(raw.get("elevation_m"))
    price_min = to_int(raw.get("price_min"))
    price_max = to_int(raw.get("price_max"))
    if price_min and not price_max:
        price_max = price_min
    if price_max and not price_min:
        price_min = price_max

    raw_tags = raw.get("feature_tags") if isinstance(raw.get("feature_tags"), list) else []
    hint_tags = req_item.get("feature_hints") if isinstance(req_item.get("feature_hints"), list) else []
    tags = []
    for t in list(raw_tags) + list(hint_tags):
        ts = str(t or "").strip()
        if ts in CANONICAL_FEATURE_TAGS and ts not in tags:
            tags.append(ts)
    if elev and elev >= 900 and "高海拔避暑" not in tags:
        tags.append("高海拔避暑")
    if not tags:
        tags = ["森林區"]

    diff_code = str(raw.get("booking_difficulty_code") or "easy").strip().lower()
    if diff_code not in ("hot", "moderate", "easy", "check"):
        diff_code = "hot" if "需搶位" in tags else "easy"
    diff_map = {
        "hot": "🔥 需搶位",
        "moderate": "🟡 熱門建議提早訂",
        "easy": "🟢 相對好訂",
        "check": "⚠️ 訂位前請先確認",
    }
    if diff_code == "hot" and "需搶位" not in tags:
        tags.append("需搶位")

    booking_url = str(raw.get("booking_url") or req_item.get("official_url") or "").strip()
    intro_url = str(raw.get("intro_url") or req_item.get("official_url") or booking_url).strip()
    rules_url = str(raw.get("rules_url") or "").strip()
    map_query = urllib.parse.quote(f"{name} {county}{district} 露營區".strip())
    map_url = f"https://www.google.com/maps/search/?api=1&query={map_query}"

    submitter = str(req_item.get("submitter") or "露友").strip()
    user_pros = str(req_item.get("pros") or "").strip()
    user_cons = str(req_item.get("cons") or "").strip()

    status_code = str(raw.get("status_code") or "active").strip().lower()
    if status_code not in ("active", "check", "paused"):
        status_code = "active"
    status_label = str(raw.get("status") or ("營業中" if status_code == "active" else "需確認")).strip()

    record = {
        "order": 0,
        "id": cid,
        "name": name,
        "county": county,
        "district": district,
        "address": str(raw.get("address") or f"{county}{district}").strip(),
        "elevation_m": elev,
        "status": status_label,
        "status_code": status_code,
        "rating": str(raw.get("rating") or "").strip(),
        "feature_tags": tags[:8],
        "feature_summary": str(raw.get("feature_summary") or "、".join(tags[:4])).strip(),
        "tree_landscape": str(raw.get("tree_landscape") or "依營區現場景觀為主").strip(),
        "terrain_layout": str(raw.get("terrain_layout") or "依營區分區規劃").strip(),
        "ground_surface": str(raw.get("ground_surface") or "草地／碎石").strip(),
        "parking_mode": str(raw.get("parking_mode") or "依現場安排").strip(),
        "is_car_separated": bool(raw.get("is_car_separated")) or ("人車分離" in tags),
        "has_private_zones": bool(raw.get("has_private_zones")) or ("獨立包區" in tags),
        "is_hard_to_book": bool(raw.get("is_hard_to_book")) or (diff_code == "hot") or ("需搶位" in tags),
        "booking_difficulty": str(raw.get("booking_difficulty") or diff_map[diff_code]).strip(),
        "booking_difficulty_code": diff_code,
        "recommended_zones": str(raw.get("recommended_zones") or "依訂位頁面各區配置").strip(),
        "price_min": price_min,
        "price_max": price_max,
        "price_short": str(
            raw.get("price_short")
            or (f"NT${price_min:,}–{price_max:,}／帳" if price_min and price_max and price_min != price_max else (f"NT${price_min:,}／帳" if price_min else "依營區公告"))
        ).strip(),
        "price_detail": str(raw.get("price_detail") or "請依訂位系統最新公告費率為準").strip(),
        "night_camp_price": str(raw.get("night_camp_price") or "請洽營主或依訂位頁公告").strip(),
        "large_tent_note": str(raw.get("large_tent_note") or "搭設大型隧道帳或客廳帳前建議先確認營位尺寸").strip(),
        "booking_platform": str(raw.get("booking_platform") or req_item.get("platform") or "其他").strip(),
        "booking_method": str(raw.get("booking_method") or req_item.get("booking_note") or "透過訂位連結預約").strip(),
        "booking_url": booking_url,
        "booking_contact": str(raw.get("booking_contact") or "詳見訂位頁／官方粉專").strip(),
        "booking_guide": str(raw.get("booking_guide") or req_item.get("booking_note") or "請參閱訂位連結最新開放時段與退改規定。").strip(),
        "checkin_checkout": str(raw.get("checkin_checkout") or "依營區公告進退場時間（一般多為 10:00–12:00 進場、翌日 11:00–12:00 離場）").strip(),
        "quiet_hours": str(raw.get("quiet_hours") or "夜間 22:00 後請放低音量，避免影響其他露友休息").strip(),
        "pet_policy": str(raw.get("pet_policy") or "攜帶寵物前請先確認營區公告並全程繫繩清理排泄物").strip(),
        "facilities": str(raw.get("facilities") or "衛浴、冰箱、飲水機等設施請依訂位頁標示為準").strip(),
        "camp_rules": str(raw.get("camp_rules") or "禁止使用高耗電電器（電暖器、電磁爐、微波爐等）、禁止卡拉OK與施放煙火，垃圾請分類。").strip(),
        "rules_url": rules_url,
        "road_access": str(raw.get("road_access") or "山區路段建議白天上山並留意會車").strip(),
        "intro_url": intro_url,
        "user_pros": user_pros,
        "user_cons": user_cons,
        "notes": str(raw.get("notes") or "").strip(),
        "region_label": region_label,
        "elevation_band": elevation_band_label(elev),
        "recommended_by": submitter,
        "map_url": map_url,
    }

    # Photo candidates: Gemini photo + fallback list + Worker og:image
    photo_candidates = []
    for u in [raw.get("official_photo_url"), *(raw.get("fallback_photo_urls") or []), req_item.get("official_image")]:
        us = str(u or "").strip()
        if us.startswith("http") and not JUNK_IMG_RE.search(us) and us not in photo_candidates:
            photo_candidates.append(us)

    # Generate custom terrain & elevation SVG card (always)
    os.makedirs(IMG_DIR, exist_ok=True)
    svg_name = f"{cid}_info.svg"
    svg_rel = f"images/{svg_name}"
    with open(os.path.join(IMG_DIR, svg_name), "w", encoding="utf-8") as f:
        f.write(make_info_svg(record))

    # Download & magic-byte verify real photo (fallback to info SVG if unavailable)
    photo_rel, used_photo_url = download_verified_image(photo_candidates, f"{cid}_site")
    record["images"] = {
        "photo": photo_rel or svg_rel,
        "has_real_photo": bool(photo_rel),
        "info_svg": svg_rel,
        "official_photo_url": used_photo_url,
    }

    return record


def bump_cache_busters(camp_count):
    stamp = now_tw().strftime("%Y%m%d-%H%M")
    for path in (INDEX_HTML, ADD_HTML):
        if not os.path.exists(path):
            continue
        html_txt = open(path, "r", encoding="utf-8").read()
        html_txt = re.sub(r"(\.(?:css|js)\?v=)[0-9-]+", rf"\g<1>{stamp}", html_txt)
        if path == INDEX_HTML:
            html_txt = re.sub(
                r'(<span class="tab-count" id="count-catalog">)\d+(</span>)',
                rf"\g<1>{camp_count}\g<2>",
                html_txt,
            )
            html_txt = re.sub(
                r'(<span id="filter-summary">顯示全部 )\d+( 個候選營地</span>)',
                rf"\g<1>{camp_count}\g<2>",
                html_txt,
            )
        with open(path, "w", encoding="utf-8") as f:
            f.write(html_txt)
    print(f"Updated cache-busters to ?v={stamp} (count={camp_count})")


def push_sheet_webhook(camps):
    url = os.environ.get("SHEET_WEBHOOK_URL", "").strip()
    secret = os.environ.get("SHEET_WEBHOOK_SECRET", "").strip()
    if not url:
        return
    rows = [sync_mod.HEADERS]
    for i, c in enumerate(camps, start=2):
        rows.append(sync_mod.camp_to_row(c, i))
    payload = {
        "secret": secret,
        "tab": os.environ.get("CAMP_SHEET_TAB", "營地總表"),
        "rows": rows,
    }
    try:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json; charset=utf-8", "User-Agent": "camp-compare-auto-ingest/1.0"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            print(f"  [ok] Sheet webhook synced: HTTP {resp.status}")
    except Exception as e:
        print(f"  [warn] Sheet webhook skipped/failed (non-fatal): {e}")


def cmd_run(args):
    data = sync_mod.worker_api("GET", "/api/requests?status=pending", admin=False)
    pending = data.get("requests") or []
    print(f"Found {len(pending)} pending campsite request(s).")

    manifest = []
    if args.dry_run or not pending:
        if args.manifest:
            with open(args.manifest, "w", encoding="utf-8") as f:
                json.dump(manifest, f, ensure_ascii=False, indent=2)
        if args.dry_run:
            print("[dry-run] Inspected queue without calling Gemini or writing files.")
        return

    with open(DATA_JSON, "r", encoding="utf-8") as f:
        catalog = json.load(f)
    camps = catalog.get("camps") or []
    existing_ids = {c["id"] for c in camps}

    os.makedirs(RESEARCH_DIR, exist_ok=True)
    processed = 0
    for req_item in pending[: args.max]:
        req_id = req_item.get("id", "")
        label = req_item.get("camp_name_hint") or req_item.get("official_title") or req_item.get("official_url")
        print(f"\nProcessing {req_id}: {label}")
        try:
            raw_ai, used_model = call_gemini_research(req_item)
            camp = normalize_camp_record(raw_ai, req_item, existing_ids)
            existing_ids.add(camp["id"])

            # Save provenance research/<id>.json
            prov = {
                "ingested_at": now_tw().isoformat(),
                "request_id": req_id,
                "gemini_model": used_model,
                "request": req_item,
                "camp": camp,
            }
            with open(os.path.join(RESEARCH_DIR, f"{camp['id']}.json"), "w", encoding="utf-8") as f:
                json.dump(prov, f, ensure_ascii=False, indent=2)

            # Prepend newly ingested camp and renumber order
            camps.insert(0, camp)
            for idx, c in enumerate(camps, start=1):
                c["order"] = idx

            manifest.append({"request_id": req_id, "camp_id": camp["id"], "title": camp["name"]})
            processed += 1
            print(f"  [ok] Added campsite '{camp['name']}' (id={camp['id']}, real_photo={camp['images']['has_real_photo']})")
        except Exception as e:
            print(f"  [error] Failed to ingest {req_id}: {e}")

    if processed > 0:
        catalog["generated_at"] = now_tw().isoformat()
        catalog["count"] = len(camps)
        catalog["camps"] = camps
        with open(DATA_JSON, "w", encoding="utf-8") as f:
            json.dump(catalog, f, ensure_ascii=False, indent=2)
        with open(DATA_JS, "w", encoding="utf-8") as f:
            f.write("window.CAMP_DATA = ")
            json.dump(catalog, f, ensure_ascii=False, indent=2)
            f.write(";\n")
        bump_cache_busters(len(camps))
        push_sheet_webhook(camps)

    if args.manifest:
        with open(args.manifest, "w", encoding="utf-8") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)


def cmd_mark_done_batch(args):
    if not os.path.exists(args.manifest_file):
        print("Manifest file not found; nothing to mark done.")
        return
    with open(args.manifest_file, "r", encoding="utf-8") as f:
        items = json.load(f)
    for item in items:
        req_id = item.get("request_id")
        camp_id = item.get("camp_id", "")
        title = item.get("title", "")
        if not req_id:
            continue
        res = sync_mod.worker_api(
            "PATCH",
            f"/api/requests/{req_id}",
            {
                "status": "done",
                "camp_id": camp_id,
                "admin_note": f"已由雲端引擎自動查證並收錄上線：{title}",
            },
            admin=True,
        )
        print(f"Marked done: {req_id} -> {camp_id} ({res.get('ok')})")


def main():
    parser = argparse.ArgumentParser(description="Camp-compare zero-cost auto-ingest CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run", help="Fetch pending campsite requests and auto-ingest")
    p_run.add_argument("--max", type=int, default=3, help="Max requests to process per run")
    p_run.add_argument("--dry-run", action="store_true", help="Inspect queue without writing or calling Gemini")
    p_run.add_argument("--manifest", default="", help="Output manifest JSON path for mark-done-batch")
    p_run.set_defaults(func=cmd_run)

    p_done = sub.add_parser("mark-done-batch", help="Mark ingested requests done in Worker KV")
    p_done.add_argument("manifest_file", help="Manifest JSON produced by `run`")
    p_done.set_defaults(func=cmd_mark_done_batch)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
