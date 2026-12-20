# 營地候選清單（Camp-compare）

台灣特色露營區候選清單、訂位連結與營區公告守則整理系統。採用 **0 成本、全自動無人值守** 雲端架構（GitHub Pages + Cloudflare Worker/KV + 5 分鐘 Cron 事件喚醒 GitHub Actions + Gemini 免費層 + Google Sheets「營地總表」）。

## 線上資源

- **互動式網站（GitHub Pages）**：https://stewen65-pixel.github.io/Camp-compare/
- **新增營地投稿頁（免登入）**：https://stewen65-pixel.github.io/Camp-compare/add.html
- **Google Sheet 結構化分頁（營地總表）**：https://docs.google.com/spreadsheets/d/1zfgW9vcMAW5rUUidU0mtKTyRgnfBrYDpi7frT2n4uaY/edit
- **雲端即時狀態巡檢（Worker Digest）**：https://camp-compare-api.stewen65.workers.dev/api/digest

## 核心功能

1. **營地特色複選篩選（AND 交集）**
   - 支援 15 種露友核心標籤：`原始森林`、`森林區`、`有展望`、`落羽松`、`櫻花`、`楓葉`、`階梯狀`、`獨立包區`、`需搶位`、`溪流戲水`、`人車分離`、`螢火蟲`、`高海拔避暑`、`平緩好開`、`免裝備`。
   - 搭配縣市篩選、訂位平台篩選（愛露營／露營樂／官網線上／FB・Line 私訊／電話／開心露營）、海拔／價位／評級排序，以及快捷開關（已去過、相對好訂、全站切換地形標高卡）。
2. **訂位方式與連結＋營區公告守則／訂位介紹**
   - 每張營地卡片皆直接提供「立即訂位／官方入口」按鈕、搶位熱度標示與「營區守則與訂位介紹」預覽。
   - 點開詳情視窗可一次檢視完整訂位開放時間、夜衝規定、進退場時間、門禁與寵物規定、高耗電電器限制、大帳提醒與路況。
3. **實景照片 ↔ 地形標高卡即時切換**
   - 已收錄的 39 個營地 100% 配有經 magic-bytes 驗證的真實營地照片，並搭配自動生成的等高線海拔與特色標籤 SVG 卡。
4. **並列比較（2–4 區）與完整總表匯出**
   - 內建 6 組露營情境主題預設對比，並支援 UTF-8 BOM CSV、Markdown、JSON 一鍵匯出。
5. **免登入多人協作與雲端全自動收錄**
   - 任何人在 `add.html` 貼上愛露營、露營樂、開心露營、營區官網、官方粉專或 Google 地圖連結並填寫暱稱即可送出。
   - 詳情視窗支援雲端同步的露友優點／缺點即時筆記（附作者刪除憑證）。

## 本機常用指令

```bash
# 重新產生資料集與地形卡
python3 scripts/generate_assets_and_data.py

# 同步結構化資料至 Google Sheet 分頁「營地總表」（不動原始「工作表1」）
python3 scripts/sync.py push

# 查看雲端待收錄清單與巡檢狀態
python3 scripts/sync.py inbox
python3 scripts/sync.py digest

# 本機預覽網站
python3 -m http.server 8765 -d site
```

更多雲端自動化架構與免維護說明請參閱 [docs/CLOUD_AUTOMATION_GUIDE.md](docs/CLOUD_AUTOMATION_GUIDE.md)。
