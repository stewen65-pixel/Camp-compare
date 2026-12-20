# 營地候選清單｜0 成本雲端自動化維運手冊

本系統完全依照零成本、靜默無人值守架構建置，日常使用完全不需要人工介入或付費主機。

## 架構總覽

```text
訪客開啟 GitHub Pages (site/index.html & site/add.html)
  ├─ 貼上營地訂位頁 / 官網 / 粉專 → Cloudflare Worker (camp-compare-api)
  │    ├─ POST /api/verify：伺服端驗網域、抓 og:title / og:image
  │    ├─ POST /api/requests：寫入 Cloudflare KV（自動去重 409）
  │    └─ 每 5 分鐘 Cron（*/5 * * * *）：
  │         ├─ 無新申請：不寫 KV（每小時僅更新 1 次心跳）、0 次喚醒 GitHub Actions
  │         └─ 有新申請：觸發 GitHub Actions `auto-ingest.yml`（30 分鐘冷卻防重複）
  │
  └─ GitHub Actions `auto-ingest.yml`（按需執行）
       ├─ 執行 `scripts/auto_ingest.py run`：
       │    ├─ 透過 Bing zh-TW RSS 取得最新公開摘要
       │    ├─ 呼叫 Gemini 免費層（gemini-4-helium → gemini-3.5-flash-lite → gemini-flash-lite-latest）
       │    ├─ 下載並驗證實景照片 + 產出地形標高卡 `_info.svg`
       │    ├─ 更新 `research/<id>.json`、`site/data/camps.json`、`site/data/camps.js` 與 `?v=` 版本號
       │    └─ 若已設定 Apps Script Webhook，順便同步 Google Sheet「營地總表」
       ├─ 驗證 JSON / JS 語法 → 自動 commit & push 到 `main`
       ├─ `push` 成功後呼叫 `mark-done-batch` 將 Worker KV 標記為 `done`
       └─ 執行內建 `deploy_pages` job 發布新版 GitHub Pages
```

## 必要 Secrets 清單

### 1. Cloudflare Worker Secrets（`camp-compare-api`）
- `ADMIN_TOKEN`：管理員隨機金鑰（供 `mark-done-batch` 與手動 `/api/cron/run` 認證）
- `GH_WORKFLOW_TOKEN`：GitHub Fine-grained PAT（需具 `stewen65-pixel/Camp-compare` 的 `Actions: Read and write` 權限，讓 Worker 在有新投稿時喚醒 `auto-ingest.yml`）

### 2. GitHub Repository Secrets（`stewen65-pixel/Camp-compare`）
- `CAMP_WORKER_ADMIN_TOKEN`：與 Worker `ADMIN_TOKEN` 相同
- `GEMINI_API_KEY`：Google AI Studio 免費層 API Key
- `SHEET_WEBHOOK_URL`（選配）：若希望每次自動收錄新營地時也免登入自動同步 Google Sheet「營地總表」，可於試算表「擴充功能 → Apps Script」貼上 `scripts/apps_script_sheet_sync.gs`，設定指令碼屬性 `WEBHOOK_SECRET`，部署為「所有人」存取的網路應用程式後填入網址。
- `SHEET_WEBHOOK_SECRET`（選配）：與 Apps Script `WEBHOOK_SECRET` 相同。

## 靜默運行原則

- 不寄信、不推播、不自動建立 GitHub Issue。
- 隨時可開啟 https://camp-compare-api.stewen65.workers.dev/api/digest 查看最新巡檢心跳、待處理筆數與雲端筆記數量。
- 也可至 GitHub Actions 手動執行 `Auto-Ingest Pending Campsites`（支援 `dry_run: true` 空轉檢查）。
