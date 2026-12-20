#!/usr/bin/env python3
"""
Two-way sync between Google Sheets ('營地總表'), Cloudflare Worker ('camp-compare-api'),
and the Taiwan Campsite Candidate Catalog (Camp-compare).

Usage:
  python3 scripts/sync.py push
  python3 scripts/sync.py inbox
  python3 scripts/sync.py digest
  python3 scripts/sync.py cron-run [--force]
  python3 scripts/sync.py mark-done <req_id> --camp-id <id>
  python3 scripts/sync.py notes
  python3 scripts/sync.py delete-note <camp_id> <note_id>
  python3 scripts/sync.py add-camp <json_path>
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_JSON = os.path.join(ROOT, "site", "data", "camps.json")
DATA_JS = os.path.join(ROOT, "site", "data", "camps.js")
CONFIG_PATH = os.path.join(ROOT, ".sheet-config.json")
WORKER_CONFIG_PATH = os.path.join(ROOT, ".worker-config.json")

DEFAULT_WORKER_URL = "https://camp-compare-api.stewen65.workers.dev"
DEFAULT_SPREADSHEET_ID = "1zfgW9vcMAW5rUUidU0mtKTyRgnfBrYDpi7frT2n4uaY"


def load_worker_config():
    url = os.environ.get("CAMP_WORKER_URL", "").rstrip("/")
    token = os.environ.get("CAMP_WORKER_ADMIN_TOKEN", "")
    if os.path.exists(WORKER_CONFIG_PATH):
        with open(WORKER_CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
            url = (cfg.get("worker_url") or cfg.get("api_base") or url).rstrip("/")
            token = cfg.get("admin_token") or token
    if not url:
        url = DEFAULT_WORKER_URL
    return url, token


def load_sheet_config():
    sid = os.environ.get("CAMP_SPREADSHEET_ID", "")
    tab = os.environ.get("CAMP_SHEET_TAB", "營地總表")
    if os.path.exists(CONFIG_PATH):
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
            sid = cfg.get("spreadsheet_id", sid)
            tab = cfg.get("sheet_tab", tab)
    if not sid:
        sid = DEFAULT_SPREADSHEET_ID
    return sid, tab


SPREADSHEET_ID, SHEET_TAB = load_sheet_config()


def worker_api(method, path, body=None, admin=False):
    base, token = load_worker_config()
    headers = {"User-Agent": "camp-compare-sync/1.0"}
    if admin:
        if not token:
            raise RuntimeError("Missing admin_token in .worker-config.json or CAMP_WORKER_ADMIN_TOKEN")
        headers["X-Admin-Token"] = token
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


HEADERS = [
    "id",                    # 0  A
    "縣市地區",              # 1  B
    "營地名稱",              # 2  C
    "實景圖預覽",            # 3  D -> =IF(AC2<>"",IMAGE(AC2),"")
    "營業狀態",              # 4  E
    "評級",                  # 5  F
    "海拔 (m)",              # 6  G
    "營地特色標籤",          # 7  H
    "搶位熱度",              # 8  I
    "特色精華摘要",          # 9  J
    "林相與景觀特色",        # 10 K
    "地形與分區規劃",        # 11 L
    "優質包區／推薦區域",    # 12 M
    "地面鋪面",              # 13 N
    "車輛停放／人車分離",    # 14 O
    "價位簡述",              # 15 P
    "價位與夜衝明細",        # 16 Q
    "夜衝規定",              # 17 R
    "訂位平台",              # 18 S
    "訂位方式與聯絡",        # 19 T
    "訂位直接連結",          # 20 U
    "營區訂位介紹",          # 21 V
    "進場／退場時間",        # 22 W
    "音量管制與寵物規範",    # 23 X
    "營區公告守則",          # 24 Y
    "衛浴與營區設施",        # 25 Z
    "路況與大帳提醒",        # 26 AA
    "推薦優點與備註",        # 27 AB
    "實景圖網址",            # 28 AC
    "守則／介紹原頁連結",    # 29 AD
    "Google地圖連結",        # 30 AE
    "推薦人",                # 31 AF
]


def col_letter(idx):
    out = ""
    n = idx
    while True:
        out = chr(ord("A") + (n % 26)) + out
        n = n // 26 - 1
        if n < 0:
            break
    return out


PHOTO_URL_COL = col_letter(HEADERS.index("實景圖網址"))
PHOTO_IMG_IDX = HEADERS.index("實景圖預覽")


def camp_to_row(c, row_num):
    imgs = c.get("images") or {}
    tags = "、".join(c.get("feature_tags") or [])
    rating = f"★ {c['rating']}" if c.get("rating") else "待探訪"
    quiet_pet = f"安靜時段：{c.get('quiet_hours') or '依現場'}｜寵物：{c.get('pet_policy') or '依營區規範'}"
    road_tent = f"路況：{c.get('road_access') or '—'}\n大帳：{c.get('large_tent_note') or '—'}"
    pros_notes = "\n".join(
        x for x in [
            f"優點：{c['user_pros']}" if c.get("user_pros") else "",
            f"注意：{c['user_cons']}" if c.get("user_cons") else "",
            f"備註：{c['notes']}" if c.get("notes") else "",
        ] if x
    )
    return [
        c.get("id", ""),
        c.get("region_label") or f"{c.get('county','')}・{c.get('district','')}",
        c.get("name", ""),
        f'=IF({PHOTO_URL_COL}{row_num}<>"",IMAGE({PHOTO_URL_COL}{row_num}),"")',
        c.get("status", "營業中"),
        rating,
        "" if c.get("elevation_m") is None else c.get("elevation_m"),
        tags,
        c.get("booking_difficulty", ""),
        c.get("feature_summary", ""),
        c.get("tree_landscape", ""),
        c.get("terrain_layout", ""),
        c.get("recommended_zones", ""),
        c.get("ground_surface", ""),
        c.get("parking_mode", ""),
        c.get("price_short", ""),
        c.get("price_detail", ""),
        c.get("night_camp_price", ""),
        c.get("booking_platform", ""),
        f"{c.get('booking_method','')}\n聯絡：{c.get('booking_contact','')}",
        c.get("booking_url", ""),
        c.get("booking_guide", ""),
        c.get("checkin_checkout", ""),
        quiet_pet,
        c.get("camp_rules", ""),
        c.get("facilities", ""),
        road_tent,
        pros_notes,
        imgs.get("official_photo_url", ""),
        c.get("rules_url") or c.get("intro_url") or "",
        c.get("map_url", ""),
        c.get("recommended_by", "Stewen"),
    ]


def run_gsheets(args):
    cmd = ["gsheets"] + args
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        sys.stderr.write(f"gsheets failed ({res.returncode}): {' '.join(cmd)}\n")
        sys.stderr.write(res.stdout + "\n" + res.stderr + "\n")
        sys.exit(res.returncode)
    return res.stdout


def get_sheets_map():
    out = run_gsheets(["readonly", "list-sheets", SPREADSHEET_ID, "--json"])
    data = json.loads(out)
    sheets = data if isinstance(data, list) else data.get("sheets", [])
    result = {}
    for s in sheets:
        title = s.get("title") or s.get("properties", {}).get("title")
        sid = s.get("id") if "id" in s else (s.get("sheetId") if "sheetId" in s else s.get("sheet_id", s.get("properties", {}).get("sheetId")))
        if title is not None:
            result[title] = sid
    return result


def push_to_sheet():
    if not SPREADSHEET_ID:
        raise RuntimeError("Missing spreadsheet_id in .sheet-config.json or CAMP_SPREADSHEET_ID")
    with open(DATA_JSON, "r", encoding="utf-8") as f:
        camps = json.load(f)["camps"]

    sheets = get_sheets_map()
    if SHEET_TAB not in sheets:
        print(f"Creating new tab '{SHEET_TAB}' (preserving existing sheets)...")
        run_gsheets(["mutate", "add-sheet", SPREADSHEET_ID, "--title", SHEET_TAB])
        sheets = get_sheets_map()

    sheet_id = sheets[SHEET_TAB]
    rows = [HEADERS]
    for i, c in enumerate(camps, start=2):
        rows.append(camp_to_row(c, i))

    num_rows = len(rows)
    num_cols = len(HEADERS)
    print(f"Writing {len(camps)} campsites ({num_cols} cols) to '{SHEET_TAB}' (sheetId={sheet_id})...")

    resize_req = [{
        "updateSheetProperties": {
            "properties": {
                "sheetId": sheet_id,
                "gridProperties": {
                    "rowCount": max(60, num_rows + 20),
                    "columnCount": max(34, num_cols + 2),
                    "frozenRowCount": 1,
                    "frozenColumnCount": 3,
                },
            },
            "fields": "gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount,gridProperties.frozenColumnCount",
        }
    }]
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump({"requests": resize_req}, tf, ensure_ascii=False)
        resize_path = tf.name
    try:
        run_gsheets(["mutate", "raw-batch", SPREADSHEET_ID, "-f", resize_path])
    finally:
        os.unlink(resize_path)

    batch_ops = [{"op": "write", "range": f"'{SHEET_TAB}'!A1", "data": rows}]
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump(batch_ops, tf, ensure_ascii=False)
        batch_path = tf.name
    try:
        run_gsheets(["mutate", "batch", SPREADSHEET_ID, "-f", batch_path])
    finally:
        os.unlink(batch_path)

    col_widths = [
        135, 95, 175, 165, 110, 72, 80, 210, 125,       # A..I
        245, 225, 225, 210, 130, 145, 155, 210, 185,    # J..R
        95, 200, 220, 260, 195, 200, 320, 210, 230,     # S..AA
        260, 190, 200, 180, 85,                         # AB..AF
    ]
    fmt_reqs = [
        {
            "repeatCell": {
                "range": {"sheetId": sheet_id, "startRowIndex": 0, "endRowIndex": 1, "startColumnIndex": 0, "endColumnIndex": num_cols},
                "cell": {
                    "userEnteredFormat": {
                        "backgroundColor": {"red": 0.141, "green": 0.259, "blue": 0.212},
                        "horizontalAlignment": "CENTER",
                        "verticalAlignment": "MIDDLE",
                        "wrapStrategy": "WRAP",
                        "textFormat": {"foregroundColor": {"red": 0.965, "green": 0.953, "blue": 0.925}, "bold": True, "fontSize": 10},
                    }
                },
                "fields": "userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)",
            }
        },
        {
            "repeatCell": {
                "range": {"sheetId": sheet_id, "startRowIndex": 1, "endRowIndex": num_rows, "startColumnIndex": 0, "endColumnIndex": num_cols},
                "cell": {"userEnteredFormat": {"verticalAlignment": "TOP", "wrapStrategy": "WRAP", "textFormat": {"fontSize": 10}}},
                "fields": "userEnteredFormat(verticalAlignment,wrapStrategy,textFormat)",
            }
        },
        {
            "repeatCell": {
                "range": {"sheetId": sheet_id, "startRowIndex": 1, "endRowIndex": num_rows, "startColumnIndex": PHOTO_IMG_IDX, "endColumnIndex": PHOTO_IMG_IDX + 1},
                "cell": {"userEnteredFormat": {"horizontalAlignment": "CENTER", "verticalAlignment": "MIDDLE", "backgroundColor": {"red": 1, "green": 1, "blue": 1}}},
                "fields": "userEnteredFormat(horizontalAlignment,verticalAlignment,backgroundColor)",
            }
        },
        {
            "updateDimensionProperties": {
                "range": {"sheetId": sheet_id, "dimension": "ROWS", "startIndex": 0, "endIndex": 1},
                "properties": {"pixelSize": 40},
                "fields": "pixelSize",
            }
        },
        {
            "updateDimensionProperties": {
                "range": {"sheetId": sheet_id, "dimension": "ROWS", "startIndex": 1, "endIndex": num_rows},
                "properties": {"pixelSize": 118},
                "fields": "pixelSize",
            }
        },
        {
            "updateBorders": {
                "range": {"sheetId": sheet_id, "startRowIndex": 0, "endRowIndex": num_rows, "startColumnIndex": 0, "endColumnIndex": num_cols},
                "top": {"style": "SOLID", "color": {"red": 0.85, "green": 0.83, "blue": 0.79}},
                "bottom": {"style": "SOLID", "color": {"red": 0.85, "green": 0.83, "blue": 0.79}},
                "left": {"style": "SOLID", "color": {"red": 0.85, "green": 0.83, "blue": 0.79}},
                "right": {"style": "SOLID", "color": {"red": 0.85, "green": 0.83, "blue": 0.79}},
                "innerHorizontal": {"style": "SOLID", "color": {"red": 0.88, "green": 0.86, "blue": 0.82}},
                "innerVertical": {"style": "SOLID", "color": {"red": 0.90, "green": 0.89, "blue": 0.86}},
            }
        },
    ]

    for r_idx in range(1, num_rows):
        if r_idx % 2 == 0:
            fmt_reqs.append({
                "repeatCell": {
                    "range": {"sheetId": sheet_id, "startRowIndex": r_idx, "endRowIndex": r_idx + 1, "startColumnIndex": 0, "endColumnIndex": PHOTO_IMG_IDX},
                    "cell": {"userEnteredFormat": {"backgroundColor": {"red": 0.976, "green": 0.969, "blue": 0.949}}},
                    "fields": "userEnteredFormat.backgroundColor",
                }
            })
            fmt_reqs.append({
                "repeatCell": {
                    "range": {"sheetId": sheet_id, "startRowIndex": r_idx, "endRowIndex": r_idx + 1, "startColumnIndex": PHOTO_IMG_IDX + 1, "endColumnIndex": num_cols},
                    "cell": {"userEnteredFormat": {"backgroundColor": {"red": 0.976, "green": 0.969, "blue": 0.949}}},
                    "fields": "userEnteredFormat.backgroundColor",
                }
            })

    for c_idx, px in enumerate(col_widths):
        fmt_reqs.append({
            "updateDimensionProperties": {
                "range": {"sheetId": sheet_id, "dimension": "COLUMNS", "startIndex": c_idx, "endIndex": c_idx + 1},
                "properties": {"pixelSize": px},
                "fields": "pixelSize",
            }
        })

    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump({"requests": fmt_reqs}, tf, ensure_ascii=False)
        fmt_path = tf.name
    try:
        run_gsheets(["mutate", "raw-batch", SPREADSHEET_ID, "-f", fmt_path])
    finally:
        os.unlink(fmt_path)

    print(f"✓ Synced {len(camps)} campsites to Google Sheet tab '{SHEET_TAB}'!")


def add_camp_from_json(json_path):
    with open(json_path, "r", encoding="utf-8") as f:
        new_camp = json.load(f)
    with open(DATA_JSON, "r", encoding="utf-8") as f:
        payload = json.load(f)
    camps = [c for c in payload.get("camps", []) if c.get("id") != new_camp.get("id")]
    camps.insert(0, new_camp)
    for idx, c in enumerate(camps, start=1):
        c["order"] = idx
    tz_tw = timezone(timedelta(hours=8))
    payload["camps"] = camps
    payload["meta"]["total"] = len(camps)
    payload["meta"]["updated_at"] = datetime.now(tz_tw).strftime("%Y-%m-%d %H:%M")

    with open(DATA_JSON, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    with open(DATA_JS, "w", encoding="utf-8") as f:
        f.write("window.CAMP_DATA = ")
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write(";\n")
    print(f"Prepended camp '{new_camp['name']}' ({new_camp['id']}); total={len(camps)}")


def mark_request_status(req_id, status="done", camp_id=None, admin_note=None):
    body = {"status": status}
    if camp_id:
        body["camp_id"] = camp_id
    if admin_note:
        body["admin_note"] = admin_note
    res = worker_api("PATCH", f"/api/requests/{req_id}", body=body, admin=True)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return res


def main():
    parser = argparse.ArgumentParser(description="Camp-compare sync utility")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("push", help="Push site/data/camps.json -> Google Sheet '營地總表'")
    sub.add_parser("inbox", help="List pending camp requests from Worker KV")
    sub.add_parser("digest", help="Get Worker patrol digest")
    p_cron = sub.add_parser("cron-run", help="Manually trigger Worker scheduled check")
    p_cron.add_argument("--force", action="store_true")
    p_done = sub.add_parser("mark-done", help="Mark a request done in Worker KV")
    p_done.add_argument("req_id")
    p_done.add_argument("--camp-id", required=True)
    sub.add_parser("notes", help="List cloud-synced notes")
    p_del = sub.add_parser("delete-note", help="Delete a cloud note as admin")
    p_del.add_argument("camp_id")
    p_del.add_argument("note_id")
    p_add = sub.add_parser("add-camp", help="Prepend a researched camp JSON into camps.json & camps.js")
    p_add.add_argument("json_path")

    args = parser.parse_args()
    if args.cmd == "push":
        push_to_sheet()
    elif args.cmd == "inbox":
        print(json.dumps(worker_api("GET", "/api/requests?status=pending"), ensure_ascii=False, indent=2))
    elif args.cmd == "digest":
        print(json.dumps(worker_api("GET", "/api/digest"), ensure_ascii=False, indent=2))
    elif args.cmd == "cron-run":
        print(json.dumps(worker_api("POST", "/api/cron/run", body={"force": args.force}, admin=True), ensure_ascii=False, indent=2))
    elif args.cmd == "mark-done":
        mark_request_status(args.req_id, status="done", camp_id=args.camp_id)
    elif args.cmd == "notes":
        print(json.dumps(worker_api("GET", "/api/notes"), ensure_ascii=False, indent=2))
    elif args.cmd == "delete-note":
        print(json.dumps(worker_api("DELETE", f"/api/notes/{args.camp_id}/{args.note_id}", admin=True), ensure_ascii=False, indent=2))
    elif args.cmd == "add-camp":
        add_camp_from_json(args.json_path)


if __name__ == "__main__":
    main()
