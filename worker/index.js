// Cloudflare Worker: camp-compare-api
// Zero-cost, zero-maintenance backend for Taiwan Campsite Candidate Catalog (Camp-compare).
// Handles server-side campsite URL verification, shared add-camp request queue,
// real-time cloud-synced pros/cons notes stored in Cloudflare KV (env.CAMP_KV),
// and 5-minute Cron event-driven GitHub Actions auto-ingest dispatch.

const ALLOWED_ORIGINS = new Set([
  "https://stewen65-pixel.github.io",
  "http://127.0.0.1:8765",
  "http://localhost:8765",
  "http://127.0.0.1:8000",
  "http://localhost:8000",
  "null",
]);

// Blocked non-campsite domains (e-commerce, general forums, generic shortlinks)
// Note: Taiwan campsites commonly use icamping.app, easycamp.com.tw, happycamper.tw,
// camp official websites, Facebook fan pages, Instagram, and Google Maps — all allowed.
const BLOCKED_DOMAINS = [
  { match: "shopee.tw", reason: "蝦皮為電商賣場，請改貼營地官網、愛露營、露營樂、官方粉專或 Google 地圖營地頁。" },
  { match: "momoshop.com.tw", reason: "Momo 為電商賣場，請改貼營地官方或訂位平台連結。" },
  { match: "ruten.com.tw", reason: "露天拍賣不是露營區頁面。" },
  { match: "pchome.com.tw", reason: "PChome 為購物網站，請改貼營地官方或訂位平台連結。" },
  { match: "ptt.cc", reason: "PTT 論壇討論串非營地官方頁，請改貼愛露營、露營樂、營地官網或官方粉專。" },
  { match: "dcard.tw", reason: "Dcard 論壇不是營地官方或訂位頁。" },
  { match: "mobile01.com", reason: "Mobile01 論壇文章不是營地官方或訂位頁。" },
  { match: "tiktok.com", reason: "TikTok 短影音連結非營地資訊頁，請改貼訂位平台或營地官方粉專。" },
  { match: "threads.net", reason: "Threads 貼文非營地官方主頁，請改貼訂位平台或營地官方粉專。" },
  { match: "bit.ly", reason: "不接受一般縮網址，請展開後貼上完整營地網址。" },
  { match: "reurl.cc", reason: "不接受一般縮網址，請展開後貼上完整營地網址。" },
  { match: "tinyurl.com", reason: "不接受一般縮網址，請展開後貼上完整營地網址。" },
  { match: "pse.is", reason: "不接受一般縮網址，請展開後貼上完整營地網址。" },
];

const PLATFORM_HOSTS = new Set([
  "icamping.app",
  "m.icamping.app",
  "easycamp.com.tw",
  "m.easycamp.com.tw",
  "happycamper.tw",
  "camptrip.com.tw",
  "facebook.com",
  "m.facebook.com",
  "fb.com",
  "instagram.com",
  "youtube.com",
  "youtu.be",
]);

const BARE_PATHS = new Set([
  "",
  "/index.html",
  "/home",
  "/reserve",
  "/camp/search",
  "/store/search-result",
  "/search",
]);

const TRACKING_PARAMS = [
  "srsltid",
  "fbclid",
  "gclid",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "spm",
  "mibextid",
];

const KV_REQUESTS_KEY = "requests:list";
const KV_NOTES_KEY = "notes:all";
const KV_DIGEST_KEY = "digest:state";
const CRON_SCHEDULE_LABEL = "每 5 分鐘自動巡檢一次（有新營地申請立即喚醒自動收錄，無異動每小時更新心跳）";
const DEFAULT_GITHUB_REPO = "stewen65-pixel/Camp-compare";
const MAX_HTML_BYTES = 65536;
const MAX_REQUESTS = 150;
const MAX_NOTES_PER_CAMP = 100;

function buildCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token, X-Note-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (!origin) {
    headers["Access-Control-Allow-Origin"] = "*";
  } else if (ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...buildCorsHeaders(request),
    },
  });
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function timingSafeStringEqual(provided, expected) {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(provided))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(expected))),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  if (va.length !== vb.length) return false;
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

function generateSecureToken(byteLen = 16) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isDisallowedHost(hostname) {
  const h = hostname.toLowerCase();
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "[::1]" ||
    !h.includes(".")
  ) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) {
    return true;
  }
  return false;
}

function normalizeUrlForCompare(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search).toLowerCase();
  } catch {
    return String(urlStr || "").trim().toLowerCase();
  }
}

function detectPlatformLabel(host) {
  if (host.includes("icamping.app")) return "愛露營";
  if (host.includes("easycamp.com.tw")) return "露營樂";
  if (host.includes("happycamper.tw")) return "開心露營 Happycamper";
  if (host.includes("camptrip.com.tw")) return "露營趣 Trip";
  if (host.includes("facebook.com") || host.includes("fb.com")) return "Facebook 官方粉專";
  if (host.includes("instagram.com")) return "Instagram 官方帳號";
  if (host.includes("google.com") || host.includes("goo.gl")) return "Google 地圖";
  if (host.includes("youtube.com") || host.includes("youtu.be")) return "YouTube 營區影片";
  return "營區官方網站";
}

function validateOfficialUrl(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "請先貼上營地的訂位頁（愛露營／露營樂／官網）、官方 FB 粉專或 Google 地圖網址。" };
  }
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: "網址格式不正確，請複製瀏覽器網址列的完整 https:// 網址。" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, error: "網址必須以 https:// 或 http:// 開頭。" };
  }
  if (isDisallowedHost(u.hostname)) {
    return { ok: false, error: "不支援此網域格式，請輸入公開的營地官方或訂位平台網址。" };
  }

  for (const key of TRACKING_PARAMS) {
    u.searchParams.delete(key);
  }
  if (u.protocol === "http:" && !u.hostname.endsWith("blogspot.com") && !u.hostname.includes("lilenci.com.tw")) {
    u.protocol = "https:";
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  for (const b of BLOCKED_DOMAINS) {
    if (host === b.match || host.endsWith("." + b.match)) {
      return { ok: false, error: `無法接受此網域（${host}）：${b.reason}` };
    }
  }

  const pathClean = u.pathname.replace(/\/+$/, "").toLowerCase();
  if (PLATFORM_HOSTS.has(host) && BARE_PATHS.has(pathClean) && !u.search) {
    return {
      ok: false,
      error: `這是平台首頁或搜尋頁（${u.href}），無法判定你要新增哪個營地。請點進該營地的「專屬介紹頁或訂位頁」後再複製網址。`,
    };
  }

  return {
    ok: true,
    cleanUrl: u.href,
    host,
    platform: detectPlatformLabel(host),
  };
}

function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaTag(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["'][^>]*>`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["'][^>]*>`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return decodeHtmlEntities(m[1]);
  }
  return "";
}

function extractCanonical(html, baseUrl) {
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["'][^>]*>/i,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["'][^>]*>/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      try {
        return new URL(decodeHtmlEntities(m[1]), baseUrl).href;
      } catch {
        return "";
      }
    }
  }
  return "";
}

async function readBoundedHead(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let totalBytes = 0;
  let html = "";
  try {
    while (totalBytes < MAX_HTML_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      html += decoder.decode(value, { stream: true });
      if (/<\/head>/i.test(html)) break;
    }
    html += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  return html;
}

async function handleVerify(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { ok: false, error: "請求格式錯誤（需要 JSON）。" }, 400);
  }

  const check = validateOfficialUrl(body?.url);
  if (!check.ok) {
    return jsonResponse(request, { ok: false, error: check.error }, 400);
  }

  const result = {
    ok: true,
    cleanUrl: check.cleanUrl,
    canonicalUrl: check.cleanUrl,
    host: check.host,
    platform: check.platform,
    title: "",
    description: "",
    image: "",
    previewOk: false,
    statusCode: null,
  };

  try {
    const resp = await fetch(check.cleanUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
      },
      signal: AbortSignal.timeout(8000),
    });

    result.statusCode = resp.status;
    const finalUrl = resp.url || check.cleanUrl;
    const finalCheck = validateOfficialUrl(finalUrl);
    if (!finalCheck.ok) {
      await resp.body?.cancel().catch(() => {});
      return jsonResponse(
        request,
        { ok: false, error: `此網址重新導向至無法接受的頁面：${finalCheck.error}` },
        400
      );
    }

    const contentType = (resp.headers.get("Content-Type") || "").toLowerCase();
    if (resp.ok && (contentType.includes("text/html") || contentType.includes("application/xhtml"))) {
      const html = await readBoundedHead(resp);
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const rawTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]) : "";
      const ogTitle = extractMetaTag(html, "property", "og:title");
      const title = ogTitle || rawTitle;

      const isBotWall =
        /just a moment|attention required|access denied|403 forbidden|404 not found|page not found|verify you are human|log in or sign up/i.test(
          title
        );

      if (title && !isBotWall) {
        const desc =
          extractMetaTag(html, "property", "og:description") ||
          extractMetaTag(html, "name", "description");
        const rawImg =
          extractMetaTag(html, "property", "og:image") ||
          extractMetaTag(html, "name", "twitter:image");
        let image = "";
        if (rawImg && !/ic-logo-full|web_default_share_img|favicon/i.test(rawImg)) {
          try {
            image = new URL(rawImg, finalUrl).href.replace(/^http:\/\//i, "https://");
          } catch {
            image = "";
          }
        }
        const canonical = extractCanonical(html, finalUrl);
        if (canonical) {
          const canCheck = validateOfficialUrl(canonical);
          result.canonicalUrl = canCheck.ok ? canCheck.cleanUrl : finalCheck.cleanUrl;
        } else {
          result.canonicalUrl = finalCheck.cleanUrl;
        }
        result.host = finalCheck.host;
        result.platform = finalCheck.platform;
        result.title = title.slice(0, 200);
        result.description = desc.slice(0, 400);
        result.image = image;
        result.previewOk = true;
      }
    } else {
      await resp.body?.cancel().catch(() => {});
    }
  } catch (err) {
    console.log(
      JSON.stringify({
        message: "verify_fetch_fallback",
        host: check.host,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }

  return jsonResponse(request, result, 200);
}

async function readRequests(env) {
  const list = await env.CAMP_KV.get(KV_REQUESTS_KEY, "json");
  return Array.isArray(list) ? list : [];
}

async function handleGetRequests(request, env) {
  const url = new URL(request.url);
  const statusFilter = (url.searchParams.get("status") || "all").toLowerCase();
  let list = await readRequests(env);
  if (statusFilter === "pending" || statusFilter === "done" || statusFilter === "rejected") {
    list = list.filter((r) => r.status === statusFilter);
  }
  return jsonResponse(request, { ok: true, requests: list }, 200);
}

async function handlePostRequest(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { ok: false, error: "請求格式錯誤（需要 JSON）。" }, 400);
  }

  if (body?.confirmed !== true) {
    return jsonResponse(
      request,
      { ok: false, error: "送出前必須先勾選確認目標營地資訊正確無誤。" },
      400
    );
  }

  const submitter = String(body?.submitter || "").trim().slice(0, 40);
  if (!submitter) {
    return jsonResponse(request, { ok: false, error: "請填寫推薦人暱稱（必填）。" }, 400);
  }

  const check = validateOfficialUrl(body?.official_url);
  if (!check.ok) {
    return jsonResponse(request, { ok: false, error: check.error }, 400);
  }

  const list = await readRequests(env);
  const norm = normalizeUrlForCompare(check.cleanUrl);
  const campNameHint = String(body?.camp_name_hint || "").trim().slice(0, 80);
  const existing = list.find(
    (r) =>
      r.status === "pending" &&
      normalizeUrlForCompare(r.official_url) === norm
  );
  if (existing) {
    return jsonResponse(
      request,
      {
        ok: false,
        error: `此營地連結已在待收錄清單中（由 ${existing.submitter} 提交），不需重複送出！`,
        existing,
      },
      409
    );
  }

  const rawImg = String(body?.official_image || "").trim();
  const safeImg = /^https?:\/\//i.test(rawImg) ? rawImg.slice(0, 500) : null;
  const featureHints = Array.isArray(body?.feature_hints)
    ? body.feature_hints.map((x) => String(x || "").trim().slice(0, 24)).filter(Boolean).slice(0, 12)
    : [];

  const record = {
    id: `req_${crypto.randomUUID().slice(0, 12)}`,
    status: "pending",
    official_url: check.cleanUrl,
    official_title: String(body?.official_title || "").trim().slice(0, 200) || null,
    official_image: safeImg,
    host: check.host,
    platform: check.platform,
    camp_name_hint: campNameHint || String(body?.official_title || "").trim().slice(0, 80) || check.host,
    region_hint: String(body?.region_hint || "").trim().slice(0, 40) || "",
    feature_hints: featureHints,
    booking_note: String(body?.booking_note || "").trim().slice(0, 160) || "",
    submitter,
    pros: String(body?.pros || "").trim().slice(0, 500) || "",
    cons: String(body?.cons || "").trim().slice(0, 500) || "",
    submitted_at: new Date().toISOString(),
  };

  const next = [record, ...list].slice(0, MAX_REQUESTS);
  await env.CAMP_KV.put(KV_REQUESTS_KEY, JSON.stringify(next));

  console.log(
    JSON.stringify({
      message: "camp_request_created",
      id: record.id,
      host: record.host,
      camp_name_hint: record.camp_name_hint,
      submitter: record.submitter,
    })
  );

  return jsonResponse(request, { ok: true, request: record }, 201);
}

async function isAdmin(request, env) {
  const token = request.headers.get("X-Admin-Token") || "";
  return timingSafeStringEqual(token, env.ADMIN_TOKEN || "");
}

async function handlePatchRequest(request, env, reqId) {
  if (!(await isAdmin(request, env))) {
    return jsonResponse(request, { ok: false, error: "Unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { ok: false, error: "Invalid JSON" }, 400);
  }

  const list = await readRequests(env);
  const idx = list.findIndex((r) => r.id === reqId);
  if (idx < 0) {
    return jsonResponse(request, { ok: false, error: "Request not found" }, 404);
  }

  const allowedStatuses = new Set(["pending", "done", "rejected"]);
  if (body.status && allowedStatuses.has(body.status)) {
    list[idx].status = body.status;
  }
  const itemId = typeof body.camp_id === "string" ? body.camp_id : typeof body.item_id === "string" ? body.item_id : null;
  if (itemId !== null) {
    list[idx].camp_id = itemId.trim().slice(0, 80);
  }
  if (typeof body.admin_note === "string") {
    list[idx].admin_note = body.admin_note.trim().slice(0, 200);
  }
  list[idx].updated_at = new Date().toISOString();

  await env.CAMP_KV.put(KV_REQUESTS_KEY, JSON.stringify(list));
  return jsonResponse(request, { ok: true, request: list[idx] }, 200);
}

async function handleDeleteRequest(request, env, reqId) {
  if (!(await isAdmin(request, env))) {
    return jsonResponse(request, { ok: false, error: "Unauthorized" }, 401);
  }
  const list = await readRequests(env);
  const next = list.filter((r) => r.id !== reqId);
  if (next.length === list.length) {
    return jsonResponse(request, { ok: false, error: "Request not found" }, 404);
  }
  await env.CAMP_KV.put(KV_REQUESTS_KEY, JSON.stringify(next));
  return jsonResponse(request, { ok: true, deleted: reqId }, 200);
}

async function readNotesMap(env) {
  const data = await env.CAMP_KV.get(KV_NOTES_KEY, "json");
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function sanitizeNote(note) {
  return {
    id: note.id,
    type: note.type,
    author: note.author,
    text: note.text,
    created_at: note.created_at,
  };
}

async function handleGetNotes(request, env) {
  const raw = await readNotesMap(env);
  const sanitized = {};
  for (const [campId, arr] of Object.entries(raw)) {
    if (Array.isArray(arr) && arr.length > 0) {
      sanitized[campId] = arr.map(sanitizeNote);
    }
  }
  return jsonResponse(request, { ok: true, notes: sanitized }, 200);
}

async function handlePostNote(request, env, campId) {
  if (!/^[a-z0-9-]{2,64}$/i.test(campId)) {
    return jsonResponse(request, { ok: false, error: "Invalid camp ID" }, 400);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { ok: false, error: "請求格式錯誤（需要 JSON）。" }, 400);
  }

  const type = body?.type === "con" ? "con" : body?.type === "pro" ? "pro" : null;
  const author = String(body?.author || "").trim().slice(0, 24);
  const text = String(body?.text || "").trim().slice(0, 240);

  if (!type || !author || !text) {
    return jsonResponse(
      request,
      { ok: false, error: "請填寫分類（優點/缺點）、暱稱與筆記內容。" },
      400
    );
  }

  const allNotes = await readNotesMap(env);
  if (!Array.isArray(allNotes[campId])) {
    allNotes[campId] = [];
  }

  const deleteToken = generateSecureToken(16);
  const deleteTokenHash = await sha256Hex(deleteToken);

  const stored = {
    id: `n_${crypto.randomUUID().slice(0, 12)}`,
    type,
    author,
    text,
    created_at: new Date().toISOString(),
    delete_token_hash: deleteTokenHash,
  };

  allNotes[campId].push(stored);
  if (allNotes[campId].length > MAX_NOTES_PER_CAMP) {
    allNotes[campId] = allNotes[campId].slice(-MAX_NOTES_PER_CAMP);
  }

  await env.CAMP_KV.put(KV_NOTES_KEY, JSON.stringify(allNotes));

  console.log(
    JSON.stringify({
      message: "camp_note_created",
      campId,
      noteId: stored.id,
      type,
      author,
    })
  );

  return jsonResponse(
    request,
    { ok: true, note: sanitizeNote(stored), deleteToken },
    201
  );
}

async function handleDeleteNote(request, env, campId, noteId) {
  const allNotes = await readNotesMap(env);
  const list = Array.isArray(allNotes[campId]) ? allNotes[campId] : [];
  const target = list.find((n) => n.id === noteId);
  if (!target) {
    return jsonResponse(request, { ok: false, error: "Note not found" }, 404);
  }

  const adminOk = await isAdmin(request, env);
  let ownerOk = false;
  if (!adminOk && target.delete_token_hash) {
    const providedToken = request.headers.get("X-Note-Token") || "";
    if (providedToken) {
      const providedHash = await sha256Hex(providedToken);
      ownerOk = await timingSafeStringEqual(providedHash, target.delete_token_hash);
    }
  }

  if (!adminOk && !ownerOk) {
    return jsonResponse(request, { ok: false, error: "只能刪除自己送出的筆記。" }, 403);
  }

  allNotes[campId] = list.filter((n) => n.id !== noteId);
  if (allNotes[campId].length === 0) {
    delete allNotes[campId];
  }
  await env.CAMP_KV.put(KV_NOTES_KEY, JSON.stringify(allNotes));

  return jsonResponse(request, { ok: true, deleted: noteId }, 200);
}

// ---------- 24/7 Scheduled Patrol (Cloudflare Cron Trigger) ----------
async function readDigestState(env) {
  const data = await env.CAMP_KV.get(KV_DIGEST_KEY, "json");
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return {
      last_checked_at: data.last_checked_at || null,
      last_trigger: data.last_trigger || null,
      last_pending_count: Number(data.last_pending_count || 0),
      last_notes_count: Number(data.last_notes_count || 0),
      last_pending_sig: String(data.last_pending_sig || ""),
      last_notes_sig: String(data.last_notes_sig || ""),
      last_new_requests: Number(data.last_new_requests || 0),
      last_new_notes: Number(data.last_new_notes || 0),
      notified_request_ids: Array.isArray(data.notified_request_ids) ? data.notified_request_ids : [],
      notified_note_ids: Array.isArray(data.notified_note_ids) ? data.notified_note_ids : [],
      dispatched_request_ids: Array.isArray(data.dispatched_request_ids) ? data.dispatched_request_ids : [],
      last_dispatch_at: data.last_dispatch_at || null,
      last_notify_channels: Array.isArray(data.last_notify_channels) ? data.last_notify_channels : [],
    };
  }
  return {
    last_checked_at: null,
    last_trigger: null,
    last_pending_count: 0,
    last_notes_count: 0,
    last_pending_sig: "",
    last_notes_sig: "",
    last_new_requests: 0,
    last_new_notes: 0,
    notified_request_ids: [],
    notified_note_ids: [],
    dispatched_request_ids: [],
    last_dispatch_at: null,
    last_notify_channels: [],
  };
}

function flattenNotes(notesMap) {
  const flat = [];
  for (const [campId, arr] of Object.entries(notesMap || {})) {
    if (!Array.isArray(arr)) continue;
    for (const n of arr) {
      flat.push({
        id: n.id,
        camp_id: campId,
        type: n.type,
        author: n.author,
        text: n.text,
        created_at: n.created_at,
      });
    }
  }
  return flat;
}

async function triggerGithubAutoIngest(env, triggerReason = "worker-5min-cron") {
  const token = String(env.GH_WORKFLOW_TOKEN || "").trim();
  if (!token) return { sent: false, reason: "no_token" };

  const repo = String(env.GITHUB_REPO || DEFAULT_GITHUB_REPO).trim();
  const workflowFile = String(env.GH_WORKFLOW_FILE || "auto-ingest.yml").trim();
  const resp = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "camp-compare-api-worker",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        ref: "main",
        inputs: { reason: String(triggerReason).slice(0, 60) },
      }),
      signal: AbortSignal.timeout(8000),
    }
  );
  return { sent: resp.ok, status: resp.status };
}

async function runScheduledCheck(env, { trigger = "cron", force = false } = {}) {
  const [requests, notesMap, prevState] = await Promise.all([
    readRequests(env),
    readNotesMap(env),
    readDigestState(env),
  ]);

  const pending = requests.filter((r) => r.status === "pending");
  const allNotes = flattenNotes(notesMap);
  const notifiedReqSet = new Set(prevState.notified_request_ids);
  const notifiedNoteSet = new Set(prevState.notified_note_ids);
  const dispatchedSet = new Set(prevState.dispatched_request_ids);

  const newRequests = pending.filter((r) => !notifiedReqSet.has(r.id));
  const undispatchedRequests = pending.filter((r) => !dispatchedSet.has(r.id));
  const newNotes = allNotes.filter((n) => !notifiedNoteSet.has(n.id));
  const channelsUsed = [];

  // Event-driven auto-ingest: ONLY wake GitHub Actions when there is a new pending submission (or manual force / 30-min retry)
  let lastDispatchAt = prevState.last_dispatch_at || null;
  const lastDispatchMs = lastDispatchAt ? Date.parse(lastDispatchAt) : 0;
  const retryDue = pending.length > 0 && (!lastDispatchMs || Date.now() - lastDispatchMs >= 30 * 60 * 1000);
  if (env.GH_WORKFLOW_TOKEN && (undispatchedRequests.length > 0 || (force && pending.length > 0) || retryDue)) {
    try {
      const reason = undispatchedRequests.length > 0 ? "new-pending-camp" : force ? "manual-force" : "pending-retry";
      const dRes = await triggerGithubAutoIngest(env, reason);
      if (dRes.sent) {
        channelsUsed.push(`auto_ingest_dispatch(${pending.length})`);
        pending.forEach((r) => dispatchedSet.add(r.id));
        lastDispatchAt = new Date().toISOString();
      }
    } catch (_) {}
  }

  const pendingSig = pending.map((r) => r.id).join(",");
  const notesSig = `${allNotes.length}:${allNotes.length ? allNotes[allNotes.length - 1].id : ""}`;
  const prevMs = prevState.last_checked_at ? Date.parse(prevState.last_checked_at) : 0;
  const elapsedMs = Number.isFinite(prevMs) && prevMs > 0 ? Date.now() - prevMs : Infinity;
  const heartbeatDue = elapsedMs >= 55 * 60 * 1000;
  const stateChanged =
    !prevState.last_checked_at ||
    pending.length !== prevState.last_pending_count ||
    allNotes.length !== prevState.last_notes_count ||
    pendingSig !== (prevState.last_pending_sig || "") ||
    notesSig !== (prevState.last_notes_sig || "") ||
    channelsUsed.length > 0;
  const shouldPersist = force || trigger === "manual" || stateChanged || heartbeatDue;

  const nextState = {
    last_checked_at: shouldPersist ? new Date().toISOString() : prevState.last_checked_at,
    last_trigger: shouldPersist ? trigger : prevState.last_trigger,
    last_pending_count: pending.length,
    last_notes_count: allNotes.length,
    last_pending_sig: pendingSig,
    last_notes_sig: notesSig,
    last_new_requests: newRequests.length,
    last_new_notes: newNotes.length,
    notified_request_ids: Array.from(notifiedReqSet).slice(-300),
    notified_note_ids: Array.from(notifiedNoteSet).slice(-300),
    dispatched_request_ids: Array.from(dispatchedSet).slice(-300),
    last_dispatch_at: lastDispatchAt,
    last_notify_channels: channelsUsed.length > 0 ? channelsUsed : prevState.last_notify_channels,
  };

  if (shouldPersist) {
    await env.CAMP_KV.put(KV_DIGEST_KEY, JSON.stringify(nextState));
  }

  console.log(
    JSON.stringify({
      message: "scheduled_patrol_complete",
      trigger,
      persisted: shouldPersist,
      pending_count: pending.length,
      total_notes_count: allNotes.length,
      new_requests: newRequests.length,
      new_notes: newNotes.length,
      channels: channelsUsed,
    })
  );

  return {
    ok: true,
    persisted: shouldPersist,
    pending_count: pending.length,
    total_notes_count: allNotes.length,
    new_requests_count: newRequests.length,
    new_notes_count: newNotes.length,
    notified_channels: channelsUsed,
    digest: nextState,
  };
}

async function handleGetDigest(request, env) {
  const [requests, notesMap, digestState] = await Promise.all([
    readRequests(env),
    readNotesMap(env),
    readDigestState(env),
  ]);
  const pending = requests.filter((r) => r.status === "pending");
  const allNotes = flattenNotes(notesMap);
  return jsonResponse(
    request,
    {
      ok: true,
      service: "camp-compare-api",
      cron_schedule: CRON_SCHEDULE_LABEL,
      pending_count: pending.length,
      total_requests_count: requests.length,
      total_notes_count: allNotes.length,
      recent_pending: pending.slice(0, 10).map((r) => ({
        id: r.id,
        title: r.camp_name_hint || r.official_title || r.host,
        official_url: r.official_url,
        platform: r.platform || "",
        submitter: r.submitter,
        region_hint: r.region_hint || "",
        feature_hints: r.feature_hints || [],
        booking_note: r.booking_note || "",
        submitted_at: r.submitted_at,
      })),
      channels_configured: {
        auto_ingest_dispatch: Boolean(env.GH_WORKFLOW_TOKEN),
      },
      digest: {
        last_checked_at: digestState.last_checked_at,
        last_trigger: digestState.last_trigger,
        last_pending_count: digestState.last_pending_count,
        last_notes_count: digestState.last_notes_count,
        last_new_requests: digestState.last_new_requests,
        last_new_notes: digestState.last_new_notes,
        last_dispatch_at: digestState.last_dispatch_at,
        last_notify_channels: digestState.last_notify_channels,
      },
    },
    200
  );
}

async function handleManualCronRun(request, env) {
  if (!(await isAdmin(request, env))) {
    return jsonResponse(request, { ok: false, error: "Unauthorized" }, 401);
  }
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const result = await runScheduledCheck(env, { trigger: "manual", force: Boolean(body?.force) });
  return jsonResponse(request, result, 200);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: buildCorsHeaders(request) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (request.method === "GET" && (path === "/" || path === "/api/health")) {
        return jsonResponse(request, { ok: true, service: "camp-compare-api", cron_schedule: CRON_SCHEDULE_LABEL }, 200);
      }

      if (request.method === "GET" && path === "/api/digest") {
        return await handleGetDigest(request, env);
      }

      if (request.method === "POST" && path === "/api/cron/run") {
        return await handleManualCronRun(request, env);
      }

      if (request.method === "POST" && path === "/api/verify") {
        return await handleVerify(request);
      }

      if (request.method === "GET" && path === "/api/requests") {
        return await handleGetRequests(request, env);
      }

      if (request.method === "POST" && path === "/api/requests") {
        return await handlePostRequest(request, env);
      }

      const reqMatch = path.match(/^\/api\/requests\/([a-zA-Z0-9_-]+)$/);
      if (reqMatch) {
        if (request.method === "PATCH") {
          return await handlePatchRequest(request, env, reqMatch[1]);
        }
        if (request.method === "DELETE") {
          return await handleDeleteRequest(request, env, reqMatch[1]);
        }
      }

      if (request.method === "GET" && path === "/api/notes") {
        return await handleGetNotes(request, env);
      }

      const notePostMatch = path.match(/^\/api\/notes\/([a-zA-Z0-9_-]+)$/);
      if (notePostMatch && request.method === "POST") {
        return await handlePostNote(request, env, decodeURIComponent(notePostMatch[1]));
      }

      const noteDelMatch = path.match(/^\/api\/notes\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/);
      if (noteDelMatch && request.method === "DELETE") {
        return await handleDeleteNote(
          request,
          env,
          decodeURIComponent(noteDelMatch[1]),
          decodeURIComponent(noteDelMatch[2])
        );
      }

      return jsonResponse(request, { ok: false, error: "Not found" }, 404);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "unhandled_error",
          path,
          method: request.method,
          error: error instanceof Error ? error.message : String(error),
        })
      );
      return jsonResponse(request, { ok: false, error: "伺服器發生暫時性錯誤，請稍後再試。" }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledCheck(env, { trigger: event?.cron || "cron", force: false }));
  },
};
