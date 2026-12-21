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


LOGIN_WALL_RE = re.compile(r"/login(?:\.php|/|\?|$)|/checkpoint\b|accounts\.google\.com", re.I)
BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

PREFERRED_HOSTS = (
    "outdoors.tw",
    "camp8.tw",
    "icamping.app",
    "easycamp.com.tw",
    "happycamper.tw",
    "pixnet.net",
    "rvcamp.org",
    "rvcamp.biz",
    "campmeow.com.tw",
    "camping.knowhowking.com",
    "blogspot.com",
    "11recommend.com",
    "abic.com.tw",
)


def is_login_wall_url(url):
    return bool(url and LOGIN_WALL_RE.search(str(url)))


def extract_name_from_fb_url(url):
    if not url or "facebook.com" not in url.lower():
        return ""
    try:
        path = urllib.parse.unquote(urllib.parse.urlparse(url).path)
        m = re.search(r"/(?:p|pages)/([^/]+?)(?:-\d+)?(?:/\d+)?/?$", path)
        if m:
            return m.group(1).replace("-", " ").strip()
    except Exception:
        pass
    return ""


def search_ddg_tw(query, limit=8):
    """Zero-cost DuckDuckGo HTML search returning list of {title, url, snippet}."""
    try:
        u = "https://html.duckduckgo.com/html/?q=" + urllib.parse.quote(query)
        req = urllib.request.Request(
            u,
            headers={"User-Agent": BROWSER_UA, "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.5"},
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            html = resp.read(250000).decode("utf-8", errors="ignore")
        results = []
        seen = set()
        # Parse each result block
        blocks = re.split(r'<div[^>]+class="[^"]*result__body[^"]*"[^>]*>', html)[1:]
        for blk in blocks:
            m_href = re.search(r'href="([^"]*uddg=[^"]+)"', blk)
            if not m_href:
                m_href = re.search(r'class="result__a"[^>]*href="([^"]+)"', blk)
            if not m_href:
                continue
            raw_href = m_href.group(1).replace("&amp;", "&")
            m_uddg = re.search(r"uddg=([^&]+)", raw_href)
            link = urllib.parse.unquote(m_uddg.group(1)) if m_uddg else raw_href
            if not link.startswith("http") or link in seen or is_login_wall_url(link):
                continue
            seen.add(link)
            m_title = re.search(r'class="result__a"[^>]*>([\s\S]*?)</a>', blk)
            title = re.sub(r"<[^>]+>", "", m_title.group(1)).strip() if m_title else ""
            m_snip = re.search(r'class="result__snippet"[^>]*>([\s\S]*?)</(?:a|div|span)>', blk)
            snippet = re.sub(r"<[^>]+>", "", m_snip.group(1)).strip() if m_snip else ""
            results.append({"title": title, "url": link, "snippet": snippet})
            if len(results) >= limit:
                break
        return results
    except Exception as e:
        print(f"  [warn] DuckDuckGo search skipped: {e}")
        return []


def fetch_page_text_and_images(url, max_text=3200):
    """Fetch a public non-FB webpage and extract clean readable text + candidate image URLs."""
    if not url or "facebook.com" in url.lower() or "instagram.com" in url.lower() or is_login_wall_url(url):
        return "", []
    try:
        headers = {"User-Agent": BROWSER_UA, "Accept-Language": "zh-TW,zh;q=0.9"}
        if "camp8.tw" in url:
            headers["Referer"] = "https://camp8.tw/"
        elif "easycamp.com.tw" in url:
            headers["Referer"] = "https://www.easycamp.com.tw/"
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=12) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if "html" not in ctype and "xml" not in ctype:
                return "", []
            html = resp.read(350000).decode("utf-8", errors="ignore")
    except Exception as e:
        print(f"  [warn] Page fetch failed ({url[:60]}): {e}")
        return "", []

    # Extract image URLs before stripping tags
    raw_imgs = re.findall(r'https?://[^\s"\'<>\\]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"\'<>\\]*)?', html, re.I)
    img_urls, seen_i = [], set()
    for iu in raw_imgs:
        iu = iu.replace("\\/", "/").replace("&amp;", "&")
        low = iu.lower()
        if JUNK_IMG_RE.search(low) or any(
            k in low
            for k in (
                "avatar",
                "emoji",
                "sticker",
                "badge",
                "banner",
                "ads/",
                "doubleclick",
                "gravatar",
                "s180-c",
                "_s.",
                "_t.",
                "_q.",
                "150x150",
                "300x",
                "facebook.com/tr",
                "line.me",
                "pixel",
                "icon",
            )
        ):
            continue
        if iu not in seen_i:
            seen_i.add(iu)
            img_urls.append(iu)

    # Strip scripts/styles/nav/footer to get readable article text
    cleaned = re.sub(r"<(script|style|noscript|svg|header|footer|nav)[^>]*>[\s\S]*?</\1>", " ", html, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", cleaned)
    text = re.sub(r"&nbsp;|&#160;", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:max_text], img_urls[:30]


WP_CAMP_GUIDE_SITES = (
    "https://outdoors.tw",
    "https://tac0005.com",
    "https://rm2brothers.cc",
    "https://rvcamp.biz",
)

REGION_PREFIX_RE = re.compile(
    r"^(?:台灣|台北|臺北|新北|桃園|新竹|苗栗|台中|臺中|南投|嘉義|台南|臺南|高雄|屏東|宜蘭|花蓮|台東|臺東|"
    r"泰安|南庄|五峰|尖石|復興|大湖|獅潭|仁愛|魚池|信義|和平|大同|礁溪|坪林|關西|橫山|竹東|北埔|三義|卓蘭)+[縣市鄉鎮區]*"
)
CAMP_SUFFIX_RE = re.compile(r"(?:休閒|景觀|親子|森林系?|野溪|秘境)?(?:露營區|露營地|露營農場|露營莊園|營區|營地)$")


def extract_core_camp_name(name):
    s = re.sub(r"[【】\[\]()（）|｜\-—].*$", "", str(name or "")).strip()
    s = re.sub(r"\s+", "", s)
    core = REGION_PREFIX_RE.sub("", s)
    core = CAMP_SUFFIX_RE.sub("", core).strip()
    if len(core) >= 2:
        return core
    core2 = CAMP_SUFFIX_RE.sub("", s).strip()
    return core2 if len(core2) >= 2 else s[:12]


def search_tw_camp_wp_apis(core_name):
    """Query public WordPress REST APIs of major Taiwan camping guide blogs (never blocked on GitHub Actions IPs)."""
    if not core_name or len(core_name) < 2:
        return [], []
    excerpts, photo_urls = [], []
    seen_imgs = set()
    q = urllib.parse.quote(core_name)
    for base in WP_CAMP_GUIDE_SITES:
        try:
            u = f"{base}/wp-json/wp/v2/posts?search={q}&per_page=3"
            req = urllib.request.Request(u, headers={"User-Agent": BROWSER_UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                posts = json.loads(resp.read(400000).decode("utf-8", errors="ignore"))
            if not isinstance(posts, list):
                continue
            for p in posts:
                title = re.sub(r"<[^>]+>", "", (p.get("title") or {}).get("rendered") or "").strip()
                link = str(p.get("link") or "").strip()
                raw_html = (p.get("content") or {}).get("rendered") or ""
                # Must match core_name in title to avoid unrelated posts
                if core_name not in title:
                    continue
                # Extract clean images from article HTML
                for iu in re.findall(r'https?://[^\s"\'<>\\]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"\'<>\\]*)?', raw_html, re.I):
                    iu = iu.replace("\\/", "/").replace("&amp;", "&")
                    low = iu.lower()
                    if JUNK_IMG_RE.search(low) or any(
                        k in low for k in ("avatar", "emoji", "logo", "icon", "150x150", "300x", "banner", "line.me")
                    ):
                        continue
                    if iu not in seen_imgs:
                        seen_imgs.add(iu)
                        photo_urls.append(iu)
                txt = re.sub(r"<(script|style|noscript|svg)[^>]*>[\s\S]*?</\1>", " ", raw_html, flags=re.I)
                txt = re.sub(r"<[^>]+>", " ", txt)
                txt = re.sub(r"&nbsp;|&#160;", " ", txt)
                txt = re.sub(r"\s+", " ", txt).strip()
                if len(txt) > 250:
                    excerpts.append(f"【台灣露營攻略來源：{title} ({link})】\n{txt[:4500]}")
                    break  # 1 best matching article per site
        except Exception as e:
            print(f"  [warn] WP API skipped ({base}): {e}")
            continue
    print(f"  [wp-api] core='{core_name}' -> matched_articles={len(excerpts)}, imgs={len(photo_urls)}")
    return excerpts, photo_urls


def gather_web_research(req_item):
    """Gather search snippets, full-text excerpts from top public guides, and scenic photo URLs."""
    raw_url = str(req_item.get("official_url") or "").strip()
    camp_hint = (
        req_item.get("camp_name_hint")
        or req_item.get("official_title")
        or extract_name_from_fb_url(raw_url)
        or ""
    ).strip()
    region_hint = (req_item.get("region_hint") or "").strip()
    search_base = " ".join(p for p in [camp_hint, region_hint] if p).strip()
    search_base = re.sub(r"[|>].*$", "", search_base).strip()[:60]
    core_name = extract_core_camp_name(camp_hint or extract_name_from_fb_url(raw_url))

    # 1) Cloud-IP-safe Taiwan camping WP REST APIs (always works on GitHub Actions!)
    wp_excerpts, wp_photos = search_tw_camp_wp_apis(core_name)

    # 2) Supplementary DuckDuckGo HTML search (works when not rate-limited)
    r1 = search_ddg_tw(f"{search_base} 露營區", limit=8) if search_base else []
    r2 = search_ddg_tw(f"{search_base} 露營區 訂位 價位 營規", limit=6) if search_base else []

    merged, seen = [], set()
    for item in r1 + r2:
        if item["url"] not in seen:
            seen.add(item["url"])
            merged.append(item)

    # Sort preferred Taiwan camp guide domains first
    def host_score(it):
        u = it["url"].lower()
        for idx, h in enumerate(PREFERRED_HOSTS):
            if h in u:
                return idx
        return 99

    merged.sort(key=host_score)

    summary_lines = []
    discovered_fb_url = ""
    for it in merged[:10]:
        summary_lines.append(f"- {it['title']}\n  URL: {it['url']}\n  摘要: {it['snippet'][:260]}")
        if not discovered_fb_url and "facebook.com" in it["url"].lower() and not is_login_wall_url(it["url"]):
            discovered_fb_url = it["url"]

    # Fetch full text + image candidates from official_url (if non-FB) + top public pages
    pages_to_fetch = []
    if raw_url and "facebook.com" not in raw_url.lower() and not is_login_wall_url(raw_url):
        pages_to_fetch.append(raw_url)
    for it in merged:
        u = it["url"]
        if "facebook.com" in u.lower() or "instagram.com" in u.lower() or "youtube.com" in u.lower():
            continue
        if u not in pages_to_fetch:
            pages_to_fetch.append(u)
        if len(pages_to_fetch) >= 4:
            break

    excerpts = list(wp_excerpts)
    scraped_photo_urls = list(wp_photos)
    for pg in pages_to_fetch:
        txt, imgs = fetch_page_text_and_images(pg, max_text=3000)
        if txt and len(txt) > 200:
            excerpts.append(f"【來源網頁：{pg}】\n{txt}")
        for iu in imgs:
            if iu not in scraped_photo_urls:
                scraped_photo_urls.append(iu)

    web_context = "\n".join(summary_lines) if summary_lines else "（以下為台灣公開露營攻略站實證內文）"
    if excerpts:
        web_context += "\n\n【已自動抓取之公開攻略／遊記內文摘錄（請優先依據以下實證資料整理）】\n" + "\n\n".join(excerpts[:4])

    print(f"  [search] WP={len(wp_excerpts)}, DDG hits={len(merged)}, total_excerpts={len(excerpts)}, scraped_imgs={len(scraped_photo_urls)}")
    return web_context, scraped_photo_urls, discovered_fb_url


def call_gemini_research(req_item):
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Missing GEMINI_API_KEY environment variable")

    preferred = os.environ.get("GEMINI_MODEL", "gemini-4-helium").strip()
    models = [preferred]
    for fb in ("gemini-4-helium", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"):
        if fb not in models:
            models.append(fb)

    raw_url = str(req_item.get("official_url") or "").strip()
    camp_hint = (req_item.get("camp_name_hint") or req_item.get("official_title") or extract_name_from_fb_url(raw_url) or "").strip()
    region_hint = (req_item.get("region_hint") or "").strip()

    web_context, scraped_photo_urls, discovered_fb_url = gather_web_research(req_item)
    feature_hints = ", ".join(req_item.get("feature_hints") or []) or "無"

    prompt = f"""你是台灣露營區資訊查證專家。請依據以下營地申請資訊與「已自動抓取之公開攻略／遊記內文摘錄」，詳實整理該露營區的「營地特色、訂位方式與連結、營區訂位介紹與公告守則」，並只輸出單一合法 JSON 物件（不要任何額外文字）：

【待查證營地申請】
- 營地連結：{raw_url}
- 偵測標題／名稱提示：{camp_hint or '未知'}
- 縣市鄉鎮提示：{region_hint or '未知'}
- 來源平台：{req_item.get('platform') or req_item.get('host') or '未知'}
- 推薦人勾選特色：{feature_hints}
- 推薦人訂位提醒：{req_item.get('booking_note') or '無'}
- 推薦人亮點筆記：{req_item.get('pros') or '無'}
- 推薦人注意事項：{req_item.get('cons') or '無'}
- 推薦人：{req_item.get('submitter') or '露友'}

【台灣網路檢索與公開攻略實證資料】
{web_context}

【嚴格規定】
1. 優先採用上述「公開攻略／遊記內文摘錄」中的確切海拔、地址、分區帳數、價位、電話、LINE ID、訂位方式與營規；嚴禁捏造未出現的數字。
2. booking_url 與 intro_url **絕不可填入 facebook.com/login**！若原連結無法開啟或被導向登入頁，請填入實證資料中查到的官方訂位頁、LINE 帳號說明或有效粉專網址。
3. feature_tags 只能從以下標準標籤中挑選符合的項目（至少 2 項）：
   {json.dumps(CANONICAL_FEATURE_TAGS, ensure_ascii=False)}
4. 若該營區屬於「固定每季／每月定時開放訂位（例如每季首日、每月1日開放下個月表單或搶位）」，請將 "定時開放" 加入 feature_tags，並填寫 timed_release: true 與 timed_release_rule。
5. booking_platform 只能是以下之一：愛露營、露營樂、官網線上、FB／Line私訊、電話預約、開心露營、其他。
6. booking_difficulty_code 只能是："hot"（超搶位）、"moderate"（熱門建議提早訂）、"easy"（相對好訂）、"check"（需先確認）。
7. status_code 只能是 "active"（營業中）、"check"（需確認）、"paused"（暫停營業）。
8. official_photo_url 請優先填入該營地清晰純實景圖 HTTPS 網址（勿選 logo、平面圖或人臉紀念照；找不到可留 ""，系統會自動從公開遊記補抓實景照）。

【必須輸出的 JSON 欄位結構】
{{
  "id": "english-kebab-slug",
  "name": "營地正式名稱",
  "county": "縣市（例如：新竹縣、苗栗縣、南投縣、桃園市、台中市、宜蘭縣）",
  "district": "鄉鎮市區（例如：五峰鄉、泰安鄉）",
  "address": "地址或衛星導航地標",
  "elevation_m": 800,
  "status": "營業中",
  "status_code": "active",
  "rating": "4.6★",
  "feature_tags": ["有展望", "獨立包區"],
  "feature_summary": "一句話精華特色總結（40字內）",
  "tree_landscape": "林相與景觀特色（例如：雲海大景、櫻花季、螢火蟲、厚實草皮）",
  "terrain_layout": "地形與分區規劃（例如：分區小包區、階梯狀分層）",
  "ground_surface": "地面鋪面（例如：厚實草地、雨棚、碎石）",
  "parking_mode": "車輛停放方式（例如：部分人車分離／車停營位旁）",
  "is_car_separated": false,
  "has_private_zones": true,
  "is_hard_to_book": false,
  "timed_release": false,
  "timed_release_rule": "",
  "booking_difficulty": "🟡 熱門建議提早訂",
  "booking_difficulty_code": "moderate",
  "recommended_zones": "推薦區域或獨立包區名稱與帳數",
  "price_min": 1000,
  "price_max": 1200,
  "price_short": "NT$1,000–1,200／帳",
  "price_detail": "各區帳位費、包區費與額外人數費說明",
  "night_camp_price": "夜衝費用與入場時間（或寫依營主公告）",
  "large_tent_note": "營位尺寸與大帳／客廳帳容納提醒",
  "booking_platform": "FB／Line私訊",
  "booking_method": "訂位方式摘要",
  "booking_url": "實際訂位頁或官方連結",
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

    body_plain = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.1, "responseMimeType": "application/json"},
    }
    body_with_url = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "tools": [{"url_context": {}}],
        "generationConfig": {"temperature": 0.1},
    }
    # If official_url is FB/login wall, skip url_context first so Gemini relies cleanly on our scraped excerpts
    is_fb = "facebook.com" in raw_url.lower() or is_login_wall_url(raw_url)
    modes = (("plain_json", body_plain), ("url_context", body_with_url)) if is_fb else (("url_context", body_with_url), ("plain_json", body_plain))

    last_err = None
    for model in models:
        endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        for mode, payload in modes:
            req = urllib.request.Request(
                endpoint,
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "x-goog-api-key": api_key,
                    "User-Agent": "camp-compare-auto-ingest/2.0",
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
                parsed["_scraped_photo_urls"] = scraped_photo_urls
                parsed["_discovered_fb_url"] = discovered_fb_url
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

    raw_req_url = str(req_item.get("official_url") or "").strip()
    discovered_fb = str(raw.get("_discovered_fb_url") or "").strip()
    safe_fallback_url = "" if is_login_wall_url(raw_req_url) else raw_req_url
    if not safe_fallback_url and discovered_fb:
        safe_fallback_url = discovered_fb

    booking_url = str(raw.get("booking_url") or "").strip()
    if not booking_url or is_login_wall_url(booking_url):
        booking_url = safe_fallback_url or discovered_fb

    intro_url = str(raw.get("intro_url") or "").strip()
    if not intro_url or is_login_wall_url(intro_url):
        intro_url = safe_fallback_url or discovered_fb or booking_url

    rules_url = str(raw.get("rules_url") or "").strip()
    if is_login_wall_url(rules_url):
        rules_url = ""

    timed_release = bool(raw.get("timed_release")) or ("定時開放" in tags)
    timed_release_rule = str(raw.get("timed_release_rule") or "").strip()
    if timed_release and "定時開放" not in tags:
        tags.append("定時開放")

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
        "feature_tags": tags[:9],
        "feature_summary": str(raw.get("feature_summary") or "、".join(tags[:4])).strip(),
        "tree_landscape": str(raw.get("tree_landscape") or "依營區現場景觀為主").strip(),
        "terrain_layout": str(raw.get("terrain_layout") or "依營區分區規劃").strip(),
        "ground_surface": str(raw.get("ground_surface") or "草地／碎石").strip(),
        "parking_mode": str(raw.get("parking_mode") or "依現場安排").strip(),
        "is_car_separated": bool(raw.get("is_car_separated")) or ("人車分離" in tags),
        "has_private_zones": bool(raw.get("has_private_zones")) or ("獨立包區" in tags),
        "is_hard_to_book": bool(raw.get("is_hard_to_book")) or (diff_code == "hot") or ("需搶位" in tags),
        "timed_release": timed_release,
        "timed_release_rule": timed_release_rule,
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

    # Photo candidates: Gemini photo + fallback list + Worker og:image + scraped public guide photos
    photo_candidates = []
    for u in [
        raw.get("official_photo_url"),
        *(raw.get("fallback_photo_urls") or []),
        req_item.get("official_image"),
        *(raw.get("_scraped_photo_urls") or []),
    ]:
        us = str(u or "").strip()
        if us.startswith("http") and not JUNK_IMG_RE.search(us) and not is_login_wall_url(us) and us not in photo_candidates:
            photo_candidates.append(us)

    # Generate custom terrain & elevation SVG card (always)
    os.makedirs(IMG_DIR, exist_ok=True)
    svg_name = f"{cid}_info.svg"
    svg_rel = f"images/{svg_name}"
    with open(os.path.join(IMG_DIR, svg_name), "w", encoding="utf-8") as f:
        f.write(make_info_svg(record))

    # Download up to 5 verified scenic photos (deduplicated, resized <= 960px, skipping white-bg maps)
    saved_photos, used_urls = download_multi_scenic_photos(photo_candidates, cid, max_photos=5)
    if not saved_photos:
        photo_rel, used_photo_url = download_verified_image(photo_candidates, f"{cid}_site")
        if photo_rel:
            saved_photos = [photo_rel]
            used_urls = [used_photo_url]

    record["images"] = {
        "photo": saved_photos[0] if saved_photos else svg_rel,
        "photos": saved_photos,
        "has_real_photo": bool(saved_photos),
        "info_svg": svg_rel,
        "official_photo_url": used_urls[0] if used_urls else "",
    }

    return record


def pick_clean_scenic_with_gemini_vision(pool, max_photos=5):
    """Use 1 free Gemini Vision call on a numbered contact sheet to reject portraits/souvenirs, food-only, and text/sign collages."""
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key or len(pool) <= 1:
        return list(range(min(len(pool), max_photos)))
    try:
        import base64
        import io
        from PIL import Image, ImageDraw

        TW, TH, LH = 240, 160, 24
        cols = min(4, len(pool))
        rows_n = (len(pool) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * TW, rows_n * (TH + LH)), (25, 25, 25))
        draw = ImageDraw.Draw(sheet)
        for i, item in enumerate(pool):
            r, c = divmod(i, cols)
            thumb = item["im"].copy()
            thumb.thumbnail((TW - 4, TH - 4))
            sheet.paste(thumb, (c * TW + (TW - thumb.width) // 2, r * (TH + LH) + (TH - thumb.height) // 2))
            draw.rectangle([c * TW, r * (TH + LH) + TH, (c + 1) * TW - 1, (r + 1) * (TH + LH) - 1], fill=(35, 65, 48))
            draw.text((c * TW + 6, r * (TH + LH) + TH + 5), f"#{i}", fill=(255, 255, 255))

        buf = io.BytesIO()
        sheet.save(buf, "JPEG", quality=78, optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        prompt = (
            f"這是一張包含 0 到 {len(pool)-1} 編號的露營區候選照片聯絡表。"
            f"請選出最多 {max_photos} 張最適合當作露營區官網實景展示的『純營地實景照』（草地、森林、帳篷、雲海、山景、溪流、營區設施等）。\n"
            "【必須嚴格排除以下類型】：\n"
            "1. 有明顯人臉、情侶／親子／家庭／團體看鏡頭擺拍的『生活紀念照』或人物特寫。\n"
            "2. 只有食物、餐點、泡麵、烤肉、甜點、飲料的特寫照。\n"
            "3. 道路指標／路牌拼圖、純文字公告海報、平面地圖、與營地無關的店面或寵物大特寫。\n"
            "請把最開闊、最有代表性的純營地風景實景照排在第一位。\n"
            '只回傳合法 JSON：{"selected": [0, 3, ...]}（若全不合格請回傳 []）。'
        )
        preferred = os.environ.get("GEMINI_MODEL", "gemini-4-helium").strip()
        models = [preferred] + [m for m in ("gemini-4-helium", "gemini-3.5-flash-lite", "gemini-flash-lite-latest") if m != preferred]
        for model in models:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            payload = {
                "contents": [
                    {
                        "role": "user",
                        "parts": [
                            {"text": prompt},
                            {"inlineData": {"mimeType": "image/jpeg", "data": b64}},
                        ],
                    }
                ],
                "generationConfig": {"temperature": 0.0, "responseMimeType": "application/json"},
            }
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=45) as resp:
                    res = json.loads(resp.read().decode("utf-8"))
                parts = ((res.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
                txt = "\n".join(p.get("text", "") for p in parts if isinstance(p, dict))
                parsed = extract_json_object(txt)
                sel = [int(x) for x in (parsed.get("selected") or []) if isinstance(x, (int, float)) or str(x).isdigit()]
                clean_sel = []
                for idx in sel:
                    if 0 <= idx < len(pool) and idx not in clean_sel:
                        clean_sel.append(idx)
                print(f"  [vision] {model} filtered {len(pool)} candidates -> kept {clean_sel[:max_photos]}")
                if clean_sel:
                    return clean_sel[:max_photos]
                return []
            except Exception as e:
                print(f"  [warn] Vision filter failed ({model}): {e}")
                continue
    except Exception as e:
        print(f"  [warn] Vision filter skipped: {e}")
    return list(range(min(len(pool), max_photos)))


def download_multi_scenic_photos(candidates, cid, max_photos=5):
    """Download up to 12 deduplicated candidates, filter portraits/food via Gemini Vision, and save up to max_photos JPEGs."""
    try:
        import io
        from PIL import Image
    except ImportError:
        return [], []

    def ahash(im):
        g = im.convert("L").resize((8, 8))
        px = list(g.get_flattened_data()) if hasattr(g, "get_flattened_data") else list(g.getdata())
        avg = sum(px) / 64.0
        return sum((1 << i) for i, p in enumerate(px) if p >= avg)

    def is_white_map(im):
        small = im.convert("RGB").resize((64, 64))
        px = list(small.get_flattened_data()) if hasattr(small, "get_flattened_data") else list(small.getdata())
        return sum(1 for r, g, b in px if r > 235 and g > 235 and b > 235) / len(px) > 0.42

    pool_limit = max(12, max_photos * 2)
    pool, hashes = [], []
    # Spread across candidates if many (to cover diverse views across the article)
    if len(candidates) > 24:
        step = max(1, len(candidates) // 24)
        ordered = candidates[:3] + candidates[3::step] + [u for u in candidates[3:] if u not in candidates[3::step]]
    else:
        ordered = candidates

    for u in ordered:
        if len(pool) >= pool_limit:
            break
        try:
            headers = {"User-Agent": BROWSER_UA}
            if "camp8.tw" in u:
                headers["Referer"] = "https://camp8.tw/"
            elif "easycamp.com.tw" in u:
                headers["Referer"] = "https://www.easycamp.com.tw/"
            req = urllib.request.Request(u, headers=headers)
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = resp.read(6_000_000)
            im = Image.open(io.BytesIO(data)).convert("RGB")
            w, h = im.size
            if w < 500 or h < 320 or w / h < 0.75 or w / h > 2.4:
                continue
            if is_white_map(im):
                continue
            ah = ahash(im)
            if any(bin(ah ^ eh).count("1") <= 6 for eh in hashes):
                continue
            hashes.append(ah)
            if im.width > 960:
                im = im.resize((960, int(im.height * 960 / im.width)), Image.LANCZOS)
            pool.append({"im": im, "url": u})
        except Exception:
            continue

    if not pool:
        print(f"  [photos] Saved 0/{max_photos} scenic photo(s) for {cid}")
        return [], []

    chosen_indices = pick_clean_scenic_with_gemini_vision(pool, max_photos=max_photos)
    if not chosen_indices:
        chosen_indices = list(range(min(len(pool), max_photos)))

    saved_rels, used_urls = [], []
    for slot_idx, p_idx in enumerate(chosen_indices[:max_photos], start=1):
        item = pool[p_idx]
        fname = f"{cid}_site.jpg" if slot_idx == 1 else f"{cid}_site_{slot_idx}.jpg"
        item["im"].save(os.path.join(IMG_DIR, fname), "JPEG", quality=82, optimize=True)
        saved_rels.append(f"images/{fname}")
        used_urls.append(item["url"])

    print(f"  [photos] Saved {len(saved_rels)}/{max_photos} clean scenic photo(s) for {cid}")
    return saved_rels, used_urls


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
    app_js = os.path.join(ROOT, "site", "app.js")
    if os.path.exists(app_js):
        js_txt = open(app_js, "r", encoding="utf-8").read()
        js_txt2 = re.sub(r'(const IMG_VER = ")[0-9-]+(")', rf"\g<1>{stamp}\g<2>", js_txt)
        if js_txt2 != js_txt:
            with open(app_js, "w", encoding="utf-8") as f:
                f.write(js_txt2)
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
