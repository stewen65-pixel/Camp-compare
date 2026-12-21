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
const KV_CLICKS_KEY = "clicks:counts:v1";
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
    const rawFinalUrl = resp.url || check.cleanUrl;
    const isLoginRedirect = /\/login(?:\.php|\/|\?|$)|\/checkpoint\b|accounts\.google\.com/i.test(rawFinalUrl);
    const finalUrl = isLoginRedirect ? check.cleanUrl : rawFinalUrl;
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
    if (!isLoginRedirect && resp.ok && (contentType.includes("text/html") || contentType.includes("application/xhtml"))) {
      const html = await readBoundedHead(resp);
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const rawTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]) : "";
      const ogTitle = extractMetaTag(html, "property", "og:title");
      const title = ogTitle || rawTitle;

      const isBotWall =
        /just a moment|attention required|access denied|403 forbidden|404 not found|page not found|verify you are human|log in or sign up|登入或註冊/i.test(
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
        if (canonical && !/\/login(?:\.php|\/|\?|$)|\/checkpoint\b/i.test(canonical)) {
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

// ---------- Live Booking Availability Checker (0 KV writes, Edge-Cached) ----------
const ICAMPING_GUEST_API_BASE = "https://api-guest-prod-tier-1-wwclgij22a-an.a.run.app/api/guest/v1";
const ICAMPING_GUEST_API_KEY = "AIzaSyAKQXJQUSQUChNI3-RklARZWaIzI5hh3ds";
const PHP_CALENDAR_HOSTS = new Set([
  "www.kparung700.com",
  "kparung700.com",
  "www.ssfarmcamp.com",
  "ssfarmcamp.com",
  "www.genesiscreate0129.com.tw",
  "genesiscreate0129.com.tw",
]);
const AVAIL_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function buildNightDates(checkin, nights) {
  const m = String(checkin || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const baseMs = Date.UTC(y, mo - 1, d);
  const test = new Date(baseMs);
  if (test.getUTCFullYear() !== y || test.getUTCMonth() + 1 !== mo || test.getUTCDate() !== d) {
    return null;
  }
  const list = [];
  for (let i = 0; i < nights; i++) {
    const dt = new Date(baseMs + i * 86400000);
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    list.push(`${yy}-${mm}-${dd}`);
  }
  return list;
}

function parseZoneMetadata(name, minOrder = 1) {
  const s = String(name || "").trim();
  const isCabin = /小木屋|合掌屋|方便屋|露營屋|民宿|套房|雅房|室內|客房|木屋|狩獵帳|神殿帳|露營車|車屋|免裝備/i.test(s);
  const isPrivateName = /包區|包場|獨門|獨立|VIP|小包/i.test(s);
  let pkgMin = null;
  let pkgMax = null;

  const rangeMatch = s.match(/(\d+)\s*[~～\-至]\s*(\d+)\s*帳/);
  if (rangeMatch) {
    pkgMin = Number(rangeMatch[1]);
    pkgMax = Number(rangeMatch[2]);
  } else {
    const singleMatch =
      s.match(/(\d+)\s*帳(?:包區|包場|小包|獨立|專用|區)?/) ||
      s.match(/包(?:區|場)\s*[（(]?\s*(\d+)\s*帳?/);
    if (singleMatch) {
      pkgMin = Number(singleMatch[1]);
      pkgMax = pkgMin;
    }
  }
  if (minOrder > 1 && (!pkgMin || minOrder > pkgMin)) {
    pkgMin = minOrder;
    if (!pkgMax || pkgMax < pkgMin) pkgMax = pkgMin;
  }
  return { isCabin, isPrivateName, pkgMin, pkgMax };
}

function evaluateAvailability(rawZones, { tents, privateFirst, openHorizon = null, forceStatus = null, note = "" }) {
  if (forceStatus === "not_open") {
    return {
      status: "not_open",
      status_label: "尚未開放訂位",
      summary: openHorizon ? `目前線上僅開放至 ${openHorizon}` : note || "該日期尚未開放線上訂位",
      open_horizon: openHorizon,
      matched_private: [],
      matched_buyout: [],
      matched_regular: [],
      cabin_only: [],
      total_regular_tents: 0,
    };
  }

  const matchedPrivate = [];
  const otherPrivate = [];
  const matchedBuyout = [];
  const matchedRegular = [];
  const cabinOnly = [];
  let totalRegularTents = 0;

  for (const z of rawZones || []) {
    const rem = Number(z.remaining || 0);
    if (rem <= 0) continue;
    const cap = z.cap != null ? Number(z.cap) : null;
    const sold = z.sold != null ? Number(z.sold) : null;
    const minOrder = Math.max(1, Number(z.minOrder || 1));
    const meta = parseZoneMetadata(z.name, minOrder);

    if (meta.isCabin) {
      cabinOnly.push({
        name: z.name,
        remaining: rem,
        price: z.price || null,
      });
      continue;
    }

    const isDedicatedPrivate = Boolean(z.isPackageApi || meta.isPrivateName);
    if (isDedicatedPrivate) {
      // Determine whether sold as package unit (e.g. cap=1 for "3帳包區") or per-tent (e.g. stock=5 for "5帳包區")
      const isUnitPackage =
        (cap !== null && cap <= 3 && (!meta.pkgMax || cap < meta.pkgMax)) ||
        (cap === null && meta.pkgMax && rem < meta.pkgMax);
      const effectiveCap = isUnitPackage
        ? (meta.pkgMax ? rem * meta.pkgMax : rem * tents)
        : rem;
      const wholeZoneUntouched = !meta.pkgMax || isUnitPackage || rem >= meta.pkgMax;
      const fitsTents =
        effectiveCap >= tents &&
        (isUnitPackage ? rem >= 1 : rem >= Math.max(tents, minOrder)) &&
        wholeZoneUntouched;
      const exactFit = meta.pkgMax
        ? tents >= Math.max(1, (meta.pkgMin || meta.pkgMax) - 1) && tents <= meta.pkgMax + 1
        : true;
      const item = {
        name: z.name,
        remaining: rem,
        cap,
        pkg_min: meta.pkgMin,
        pkg_max: meta.pkgMax,
        is_unit: isUnitPackage,
        exact_fit: exactFit,
        price: z.price || null,
        label: isUnitPackage
          ? `${z.name}（剩 ${rem} 區可包）`
          : `${z.name}（剩 ${rem} 帳）`,
      };
      if (fitsTents) {
        matchedPrivate.push(item);
      } else {
        otherPrivate.push(item);
      }
      continue;
    }

    // Non-dedicated-package tent zone
    totalRegularTents += rem;
    const isUntouchedSmallZone =
      sold === 0 && cap !== null && cap >= tents && cap <= Math.max(tents + 2, 6);
    if (isUntouchedSmallZone) {
      matchedBuyout.push({
        name: z.name,
        remaining: rem,
        cap,
        price: z.price || null,
        label: `${z.name}（全空 ${rem}/${cap} 帳，可整區包下）`,
      });
    }
    matchedRegular.push({
      name: z.name,
      remaining: rem,
      cap,
      price: z.price || null,
      fits_single: rem >= tents && rem >= minOrder,
      label: cap ? `${z.name}（剩 ${rem}/${cap} 帳）` : `${z.name}（剩 ${rem} 帳）`,
    });
  }

  // Sort exact-fit private zones first
  matchedPrivate.sort((a, b) => Number(b.exact_fit) - Number(a.exact_fit) || (a.pkg_max || 99) - (b.pkg_max || 99));
  matchedBuyout.sort((a, b) => (a.cap || 99) - (b.cap || 99));
  matchedRegular.sort((a, b) => Number(b.fits_single) - Number(a.fits_single) || b.remaining - a.remaining);

  if (matchedPrivate.length > 0) {
    const topNames = matchedPrivate.slice(0, 3).map((x) => x.label).join("、");
    return {
      status: "private_available",
      private_kind: "dedicated",
      status_label: "獨立包區有位",
      summary: `可訂包區：${topNames}${matchedPrivate.length > 3 ? ` 等 ${matchedPrivate.length} 區` : ""}`,
      open_horizon: openHorizon,
      matched_private: matchedPrivate.slice(0, 6),
      matched_buyout: matchedBuyout.slice(0, 4),
      matched_regular: matchedRegular.slice(0, 6),
      cabin_only: cabinOnly.slice(0, 3),
      total_regular_tents: totalRegularTents,
    };
  }

  if (privateFirst && matchedBuyout.length > 0) {
    const topNames = matchedBuyout.slice(0, 3).map((x) => x.label).join("、");
    return {
      status: "private_available",
      private_kind: "buyout",
      status_label: "全空區可整區包下",
      summary: `尚無人訂可包區：${topNames}`,
      open_horizon: openHorizon,
      matched_private: [],
      matched_buyout: matchedBuyout.slice(0, 6),
      matched_regular: matchedRegular.slice(0, 6),
      cabin_only: cabinOnly.slice(0, 3),
      total_regular_tents: totalRegularTents,
    };
  }

  const singleFit = matchedRegular.filter((z) => z.fits_single);
  if (singleFit.length > 0 || totalRegularTents >= tents) {
    const topNames = (singleFit.length ? singleFit : matchedRegular)
      .slice(0, 3)
      .map((x) => x.label)
      .join("、");
    const splitNote = !singleFit.length && tents > 1 ? "（需分區湊帳）" : "";
    return {
      status: "available",
      private_kind: null,
      status_label: "散帳有位",
      summary: `有空位${splitNote}：${topNames}${matchedRegular.length > 3 ? `（全區共剩 ${totalRegularTents} 帳）` : ""}`,
      open_horizon: openHorizon,
      matched_private: [],
      matched_buyout: matchedBuyout.slice(0, 4),
      matched_regular: matchedRegular.slice(0, 6),
      cabin_only: cabinOnly.slice(0, 3),
      total_regular_tents: totalRegularTents,
    };
  }

  if (totalRegularTents > 0 || otherPrivate.length > 0) {
    const parts = [];
    if (totalRegularTents > 0) parts.push(`散帳僅剩 ${totalRegularTents} 帳`);
    if (otherPrivate.length > 0) parts.push(`另有 ${otherPrivate.slice(0, 2).map((x) => x.name).join("、")}`);
    return {
      status: "partial",
      private_kind: null,
      status_label: "剩餘帳數不足",
      summary: `${parts.join("；")}（少於需求的 ${tents} 帳）`,
      open_horizon: openHorizon,
      matched_private: otherPrivate.slice(0, 4),
      matched_buyout: [],
      matched_regular: matchedRegular.slice(0, 4),
      cabin_only: cabinOnly.slice(0, 3),
      total_regular_tents: totalRegularTents,
    };
  }

  if (cabinOnly.length > 0) {
    return {
      status: "partial",
      private_kind: null,
      status_label: "僅剩露營屋／住宿",
      summary: `自搭帳已滿，僅剩：${cabinOnly.slice(0, 2).map((c) => `${c.name}(${c.remaining})`).join("、")}`,
      open_horizon: openHorizon,
      matched_private: [],
      matched_buyout: [],
      matched_regular: [],
      cabin_only: cabinOnly.slice(0, 4),
      total_regular_tents: 0,
    };
  }

  return {
    status: "full",
    private_kind: null,
    status_label: "該日期已滿",
    summary: note || "所選日期目前無可訂營位",
    open_horizon: openHorizon,
    matched_private: [],
    matched_buyout: [],
    matched_regular: [],
    cabin_only: [],
    total_regular_tents: 0,
  };
}

async function cachedUpstream(cacheKey, ttlSeconds, fetcher) {
  let cache = null;
  let reqKey = null;
  try {
    if (typeof caches !== "undefined" && caches.default) {
      cache = caches.default;
      reqKey = new Request(`https://camp-avail-cache.internal/${encodeURIComponent(cacheKey)}`);
      const hit = await cache.match(reqKey);
      if (hit) {
        return await hit.json();
      }
    }
  } catch (_) {}

  const data = await fetcher();
  try {
    if (cache && reqKey && data && !data._noCache) {
      await cache.put(
        reqKey,
        new Response(JSON.stringify(data), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${ttlSeconds}`,
          },
        })
      );
    }
  } catch (_) {}
  return data;
}

async function checkIcampingAvailability(storeCode, nightDates, opts) {
  const payload = await cachedUpstream(`icamping:${storeCode}`, 180, async () => {
    const resp = await fetch(
      `${ICAMPING_GUEST_API_BASE}/case_index/store_cal_list?key=${ICAMPING_GUEST_API_KEY}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Referer: "https://m.icamping.app/",
          Origin: "https://m.icamping.app",
          "User-Agent": AVAIL_UA,
        },
        body: JSON.stringify({ store_name: storeCode }),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!resp.ok) throw new Error(`iCamping HTTP ${resp.status}`);
    const json = await resp.json();
    const cmap = typeof json.case_index_map === "string"
      ? JSON.parse(json.case_index_map || "{}")
      : json.case_index_map || {};
    const keys = Object.keys(cmap).sort();
    return { cmap, maxDate: keys.length ? keys[keys.length - 1] : null };
  });

  const { cmap, maxDate } = payload;
  const missingNight = nightDates.find((d) => !Array.isArray(cmap[d]));
  if (missingNight) {
    if (!maxDate || missingNight > maxDate) {
      return {
        ...evaluateAvailability([], { ...opts, forceStatus: "not_open", openHorizon: maxDate }),
        source_platform: "愛露營即時查詢",
        deep_link: `https://m.icamping.app/store/${storeCode}`,
      };
    }
    return {
      ...evaluateAvailability([], { ...opts, openHorizon: maxDate, note: `${missingNight} 休園或未開放` }),
      source_platform: "愛露營即時查詢",
      deep_link: `https://m.icamping.app/store/${storeCode}`,
    };
  }

  // Intersect zone availability across all nights (min remaining, max sold)
  const zoneMap = new Map();
  for (let i = 0; i < nightDates.length; i++) {
    const dayZones = cmap[nightDates[i]] || [];
    const seen = new Set();
    for (const z of dayZones) {
      const name = String(z.name || "").trim();
      if (!name) continue;
      const cap = Number(z.cap || 0);
      const sold = Number(z.sold || 0);
      const rem = Math.max(0, cap - sold);
      seen.add(name);
      if (i === 0) {
        zoneMap.set(name, { name, cap, sold, remaining: rem, minOrder: 1, price: null, isPackageApi: false });
      } else if (zoneMap.has(name)) {
        const cur = zoneMap.get(name);
        cur.remaining = Math.min(cur.remaining, rem);
        cur.sold = Math.max(cur.sold, sold);
        cur.cap = Math.min(cur.cap, cap);
      }
    }
    if (i > 0) {
      for (const [k, v] of zoneMap.entries()) {
        if (!seen.has(k)) v.remaining = 0;
      }
    }
  }

  return {
    ...evaluateAvailability(Array.from(zoneMap.values()), { ...opts, openHorizon: maxDate }),
    source_platform: "愛露營即時查詢",
    deep_link: `https://m.icamping.app/store/${storeCode}`,
  };
}

async function checkEasycampAvailability(storeId, nightDates, opts) {
  const checkin = nightDates[0];
  const lastNight = nightDates[nightDates.length - 1];
  const deepLink = `https://www.easycamp.com.tw/store/store_reservation/${storeId}/${checkin}`;

  const data = await cachedUpstream(`easycamp:${storeId}:${checkin}:${lastNight}`, 180, async () => {
    const form = new URLSearchParams({ start_date: checkin, end_date: lastNight, store_id: storeId }).toString();
    const hdrs = {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      Referer: deepLink,
      "User-Agent": AVAIL_UA,
    };
    const [rItems, rPkg] = await Promise.all([
      fetch("https://www.easycamp.com.tw/ajax_store/items_online", {
        method: "POST",
        headers: hdrs,
        body: form,
        signal: AbortSignal.timeout(10000),
      }),
      fetch("https://www.easycamp.com.tw/ajax_store/query_camp_package_area", {
        method: "POST",
        headers: hdrs,
        body: form,
        signal: AbortSignal.timeout(10000),
      }),
    ]);
    const jItems = rItems.ok ? await rItems.json().catch(() => ({})) : {};
    const jPkg = rPkg.ok ? await rPkg.json().catch(() => ({})) : {};
    const items = Array.isArray(jItems?.data) ? jItems.data : [];
    const pkgs = Array.isArray(jPkg?.data) ? jPkg.data : [];

    let stockInfo = null;
    if (items.length === 0 && pkgs.length === 0) {
      const rStock = await fetch("https://www.easycamp.com.tw/ajax_store/daily_stocks_query", {
        method: "POST",
        headers: hdrs,
        body: form,
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      if (rStock && rStock.ok) {
        stockInfo = await rStock.json().catch(() => null);
      }
    }
    return { items, pkgs, stockInfo };
  });

  const zones = [];
  for (const it of data.items || []) {
    const stock = Number(it.stock || 0);
    if (stock <= 0) continue;
    zones.push({
      name: String(it.Item_Name || "").trim(),
      remaining: stock,
      cap: null,
      sold: null,
      minOrder: Number(it.min_order || 1),
      price: Number(it.attr_total_price || it.Retail_Price || 0) || null,
      isPackageApi: false,
    });
  }
  for (const pk of data.pkgs || []) {
    const stock = Number(pk.stock || 0);
    if (stock <= 0) continue;
    zones.push({
      name: String(pk.Item_Name || "").trim(),
      remaining: stock,
      cap: null,
      sold: null,
      minOrder: Number(pk.min_order || 1),
      price: Number(pk.attr_total_price || pk.Retail_Price || 0) || null,
      isPackageApi: true,
    });
  }

  let forceStatus = null;
  let note = "";
  if (zones.length === 0 && data.stockInfo) {
    const dayMap = data.stockInfo.data && typeof data.stockInfo.data === "object" ? data.stockInfo.data : {};
    const hasOpenDay = nightDates.every((d) => dayMap[d] && Number(dayMap[d].Counts || 0) > 0);
    if (!hasOpenDay) {
      forceStatus = "not_open";
      note = "露營樂該日期尚未開放或休園";
    }
  }

  return {
    ...evaluateAvailability(zones, { ...opts, forceStatus, note }),
    source_platform: "露營樂即時查詢",
    deep_link: deepLink,
  };
}

async function checkHappycamperAvailability(slug, nightDates, opts) {
  const checkin = nightDates[0];
  const lastNight = nightDates[nightDates.length - 1];
  const deepLink = `https://www.happycamper.tw/${slug}`;

  const data = await cachedUpstream(`happycamper:${slug}:${checkin}:${lastNight}`, 180, async () => {
    const url = `https://www.happycamper.tw/api/client/${encodeURIComponent(slug)}/service/date?start=${checkin}&end=${lastNight}`;
    const resp = await fetch(url, {
      headers: { "User-Agent": AVAIL_UA, Referer: deepLink },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) throw new Error(`Happycamper HTTP ${resp.status}`);
    return await resp.json();
  });

  const dayByDate = new Map();
  for (const week of Array.isArray(data?.Data) ? data.Data : []) {
    for (const cell of Array.isArray(week) ? week : []) {
      const dt = cell?.date?.date;
      if (dt) dayByDate.set(dt, cell.date);
    }
  }

  const missing = nightDates.find((d) => !dayByDate.has(d) || !dayByDate.get(d).status || dayByDate.get(d).stopService);
  if (missing) {
    const rec = dayByDate.get(missing);
    const forceStatus = !rec ? "not_open" : "full";
    return {
      ...evaluateAvailability([], {
        ...opts,
        forceStatus,
        note: !rec ? "開心露營該日期尚未開放" : `${missing} 未開放或休園`,
      }),
      source_platform: "開心露營即時查詢",
      deep_link: deepLink,
    };
  }

  const zoneMap = new Map();
  for (let i = 0; i < nightDates.length; i++) {
    const invs = dayByDate.get(nightDates[i])?.inventories || [];
    const seen = new Set();
    for (const inv of invs) {
      const id = String(inv.campID || inv.name);
      const qty = Number(inv.quantity || 0);
      seen.add(id);
      if (i === 0) {
        zoneMap.set(id, {
          name: String(inv.name || "").trim(),
          remaining: qty,
          cap: null,
          sold: null,
          minOrder: Number(inv.minQua || 1),
          price: Number(inv.price || 0) || null,
          isPackageApi: Boolean(dayByDate.get(nightDates[i])?.reserveAll),
        });
      } else if (zoneMap.has(id)) {
        zoneMap.get(id).remaining = Math.min(zoneMap.get(id).remaining, qty);
      }
    }
    if (i > 0) {
      for (const [k, v] of zoneMap.entries()) {
        if (!seen.has(k)) v.remaining = 0;
      }
    }
  }

  return {
    ...evaluateAvailability(Array.from(zoneMap.values()), opts),
    source_platform: "開心露營即時查詢",
    deep_link: deepLink,
  };
}

async function checkPhpCampCalendar(host, nightDates, opts) {
  const checkin = nightDates[0];
  const nights = nightDates.length;
  const deepLink = `https://${host}/camp/campOrder.php?date=${checkin}`;

  const html = await cachedUpstream(`phpcal:${host}:${checkin}:${nights}`, 180, async () => {
    const url = `https://${host}/camp/camp_ajax.php?act=show_camporder_area&order_date=${checkin}&day_num=${nights}`;
    const resp = await fetch(url, {
      headers: { "User-Agent": AVAIL_UA, Referer: deepLink },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) throw new Error(`PHP Calendar HTTP ${resp.status}`);
    return { text: await resp.text() };
  });

  const rawHtml = String(html?.text || "");
  const zones = [];
  // Each zone block has <h6>Zone Name</h6> ... <select name="camp_num_..."><option value="1">...
  const blocks = rawHtml.split(/<h6>/i).slice(1);
  for (const blk of blocks) {
    const nameMatch = blk.match(/^([\s\S]*?)<\/h6>/i);
    if (!nameMatch) continue;
    const name = decodeHtmlEntities(nameMatch[1].replace(/<[^>]+>/g, " "));
    const selMatch = blk.match(/<select[^>]+name=["']camp_num_[^"']+["'][^>]*>([\s\S]*?)<\/select>/i);
    if (!selMatch) continue;
    const optsNums = Array.from(selMatch[1].matchAll(/<option[^>]+value=["'](\d+)["']/gi))
      .map((m) => Number(m[1]))
      .filter((n) => n > 0);
    if (!optsNums.length) continue;
    const maxQty = Math.max(...optsNums);
    const minQty = Math.min(...optsNums);
    const priceMatch = blk.match(/<span>\s*\$?\s*([\d,]+)\s*<\/span>/i);
    const price = priceMatch ? Number(priceMatch[1].replace(/,/g, "")) : null;
    zones.push({
      name,
      remaining: maxQty,
      cap: null,
      sold: null,
      minOrder: minQty,
      price,
      isPackageApi: false,
    });
  }

  let forceStatus = null;
  let note = "";
  if (zones.length === 0) {
    // Check if date is more than 120 days from today -> likely not yet open
    const diffDays = (Date.parse(checkin) - Date.now()) / 86400000;
    if (diffDays > 125) {
      forceStatus = "not_open";
      note = "官網目前可能尚未開放此遠期日期";
    }
  }

  return {
    ...evaluateAvailability(zones, { ...opts, forceStatus, note }),
    source_platform: "營區官網即時查詢",
    deep_link: deepLink,
  };
}

async function checkSingleCampAvailability(camp, nightDates, opts) {
  const id = String(camp?.id || "").trim();
  const urlStr = String(camp?.booking_url || "").trim();
  if (!id) return null;

  if (!urlStr || urlStr.startsWith("tel:")) {
    return {
      id,
      status: "manual",
      status_label: "需電話／私訊確認",
      summary: "此營區未提供線上即時空位系統，請直接聯繫營主確認",
      source_platform: camp?.booking_platform || "手動確認",
      deep_link: urlStr || "",
    };
  }

  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return {
      id,
      status: "manual",
      status_label: "需手動確認",
      summary: "請直接開啟營地連結確認空位",
      source_platform: camp?.booking_platform || "手動確認",
      deep_link: urlStr,
    };
  }

  const host = u.hostname.toLowerCase();
  try {
    // 1. iCamping (愛露營)
    if (host === "m.icamping.app" || host === "icamping.app") {
      const m = u.pathname.match(/\/store\/([a-zA-Z0-9_-]+)/);
      if (m) {
        const res = await checkIcampingAvailability(m[1], nightDates, opts);
        return { id, ...res };
      }
    }

    // 2. EasyCamp (露營樂)
    if (host === "www.easycamp.com.tw" || host === "easycamp.com.tw") {
      const m = u.pathname.match(/Store_(\d+)\.html/i) || u.pathname.match(/\/store\/(?:camp_stock|store_reservation)\/(\d+)/i);
      if (m) {
        const res = await checkEasycampAvailability(m[1], nightDates, opts);
        return { id, ...res };
      }
    }

    // 3. Happycamper (開心露營)
    if (host === "www.happycamper.tw" || host === "happycamper.tw") {
      const m = u.pathname.match(/^\/([a-zA-Z0-9_-]+)\/?$/);
      if (m) {
        const res = await checkHappycamperAvailability(m[1], nightDates, opts);
        return { id, ...res };
      }
    }

    // 4. Allowlisted Official PHP Calendars (戈巴侖 / 水秀 / 起初)
    if (PHP_CALENDAR_HOSTS.has(host)) {
      const canonHost = host.startsWith("www.") ? host : `www.${host}`;
      const res = await checkPhpCampCalendar(canonHost, nightDates, opts);
      return { id, ...res };
    }
  } catch (err) {
    return {
      id,
      status: "error",
      status_label: "平台暫時無回應",
      summary: `即時連線查詢逾時或受限，請點連結手動確認（${err instanceof Error ? err.message : "連線異常"}）`,
      source_platform: camp?.booking_platform || host,
      deep_link: urlStr,
    };
  }

  return {
    id,
    status: "manual",
    status_label: "需向營主確認",
    summary: "此營區為粉專／Line 或獨立官網預約，無公開自動查位介面",
    source_platform: camp?.booking_platform || host,
    deep_link: urlStr,
  };
}

async function handleAvailabilityCheck(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { ok: false, error: "請求格式錯誤（需要 JSON）。" }, 400);
  }

  const checkin = String(body?.checkin || "").trim();
  const nights = Math.min(7, Math.max(1, parseInt(body?.nights, 10) || 1));
  const tents = Math.min(30, Math.max(1, parseInt(body?.tents, 10) || 1));
  const privateFirst = body?.privateFirst !== false;
  const nightDates = buildNightDates(checkin, nights);

  if (!nightDates) {
    return jsonResponse(request, { ok: false, error: "請選擇正確的預計入住日期（YYYY-MM-DD）。" }, 400);
  }

  const camps = Array.isArray(body?.camps) ? body.camps.slice(0, 8) : [];
  if (!camps.length) {
    return jsonResponse(request, { ok: false, error: "未提供欲查詢的營地清單。" }, 400);
  }

  const results = await Promise.all(
    camps.map((c) => checkSingleCampAvailability(c, nightDates, { tents, privateFirst }))
  );

  return jsonResponse(
    request,
    {
      ok: true,
      checkin,
      nights,
      night_dates: nightDates,
      tents,
      private_first: privateFirst,
      checked_at: new Date().toISOString(),
      results: results.filter(Boolean),
    },
    200
  );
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

      if (request.method === "POST" && path === "/api/availability") {
        return await handleAvailabilityCheck(request);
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

      if (request.method === "GET" && path === "/api/clicks") {
        const raw = await env.CAMP_KV.get(KV_CLICKS_KEY, "json");
        const clicks = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        const resp = jsonResponse(request, { ok: true, clicks }, 200);
        resp.headers.set("Cache-Control", "public, max-age=30");
        return resp;
      }

      if (request.method === "POST" && path === "/api/clicks") {
        let body = null;
        try {
          body = await request.json();
        } catch {
          return jsonResponse(request, { ok: false, error: "Invalid JSON" }, 400);
        }
        const campId = String(body?.camp_id || "").trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(campId)) {
          return jsonResponse(request, { ok: false, error: "Invalid camp_id" }, 400);
        }
        const raw = await env.CAMP_KV.get(KV_CLICKS_KEY, "json");
        const clicks = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
        clicks[campId] = (Number(clicks[campId]) || 0) + 1;
        await env.CAMP_KV.put(KV_CLICKS_KEY, JSON.stringify(clicks));
        return jsonResponse(request, { ok: true, camp_id: campId, count: clicks[campId] }, 200);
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
