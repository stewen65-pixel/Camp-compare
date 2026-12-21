(() => {
  "use strict";

  const NOTES_API_BASE = "https://camp-compare-api.stewen65.workers.dev";
  const STORAGE_COMPARE = "camp_compare_selected_v1";
  const STORAGE_USER_NOTES = "camp_user_notes_v1";
  const STORAGE_NOTE_TOKENS = "camp_user_note_tokens_v1";
  const STORAGE_NICKNAME = "camp_user_nickname_v1";

  const COUNTY_ORDER = ["全部", "新北", "宜蘭", "桃園", "新竹", "苗栗", "台中", "南投"];

  const FEATURE_DEFS = [
    { key: "原始森林", icon: "🌲", cls: "ftag-forest" },
    { key: "森林區", icon: "🌳", cls: "ftag-forest" },
    { key: "有展望", icon: "⛰️", cls: "ftag-view" },
    { key: "落羽松", icon: "🍂", cls: "ftag-autumn" },
    { key: "櫻花", icon: "🌸", cls: "ftag-sakura" },
    { key: "楓葉", icon: "🍁", cls: "ftag-autumn" },
    { key: "階梯狀", icon: "🪜", cls: "ftag-terrain" },
    { key: "獨立包區", icon: "🏕️", cls: "ftag-terrain" },
    { key: "定時開放", icon: "⏰", cls: "ftag-timed" },
    { key: "需搶位", icon: "🔥", cls: "ftag-hot" },
    { key: "溪流戲水", icon: "💧", cls: "ftag-creek" },
    { key: "人車分離", icon: "🛒", cls: "ftag-neutral" },
    { key: "螢火蟲", icon: "✨", cls: "ftag-cool" },
    { key: "高海拔避暑", icon: "❄️", cls: "ftag-cool" },
    { key: "平緩好開", icon: "🚗", cls: "ftag-neutral" },
    { key: "免裝備", icon: "⛺", cls: "ftag-neutral" },
  ];

  const FEATURE_MAP = Object.fromEntries(FEATURE_DEFS.map((f) => [f.key, f]));

  const state = {
    meta: {},
    camps: [],
    activeView: "catalog",
    search: "",
    county: "全部",
    platform: "全部",
    selectedTags: new Set(),
    toggles: {
      ratedOnly: false,
      easyBook: false,
      globalSvg: false,
    },
    sortBy: "popular",
    matrixSortBy: "order",
    clickCounts: {}, // background click counts from Worker KV (camp_id -> count)
    cardMediaMode: {}, // id -> 'photo' | 'svg'
    cardPhotoIdx: {},  // id -> 0..N-1
    openNotesCards: {},
    noteDraftType: {},
    userNotes: {},
    noteTokens: {},
    notesCloudStatus: "loading",
    nickname: "",
    compareIds: [],
    diffOnly: false,
    lightbox: { items: [], idx: 0 },
    detailId: null,
    detailMedia: "photo",
    detailPhotoIdx: 0,
    avail: {
      active: false,
      checkin: "",
      nights: 1,
      tents: 3,
      privateFirst: true,
      filter: "all", // all | private_only | manual | regular_only | partial | full
      loading: false,
      checkedAt: null,
      results: {}, // campId -> availability object
    },
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function nl2br(str) {
    return esc(str).replace(/\n/g, "<br>");
  }

  function showToast(msg) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2400);
  }

  function getCamp(id) {
    return state.camps.find((c) => c.id === id);
  }

  function renderFeatureTag(tag) {
    const def = FEATURE_MAP[tag] || { icon: "🏷️", cls: "ftag-neutral" };
    return `<span class="ftag ${def.cls}">${def.icon} ${esc(tag)}</span>`;
  }

  function diffBadge(c) {
    const cls =
      c.booking_difficulty_code === "hard"
        ? "badge-diff-hard"
        : c.booking_difficulty_code === "easy"
        ? "badge-diff-easy"
        : "badge-diff-medium";
    return `<span class="badge ${cls}">${esc(c.booking_difficulty || "🟡 假日熱門")}</span>`;
  }

  function statusAlertBadge(c) {
    if (c.status_code === "paused") {
      return `<span class="badge badge-danger">⚠️ ${esc(c.status)}</span>`;
    }
    if (c.status_code === "check") {
      return `<span class="badge badge-warn">ℹ️ ${esc(c.status)}</span>`;
    }
    return "";
  }

  function bookingActionLabel(c) {
    const url = c.booking_url || "";
    if (url.startsWith("tel:")) return `📞 致電預約`;
    if (c.booking_platform === "愛露營") return `愛露營線上訂位 ↗`;
    if (c.booking_platform === "露營樂") return `露營樂線上訂位 ↗`;
    if (c.booking_platform === "官網線上") return `前往官網訂位 ↗`;
    if (c.booking_platform === "開心露營") return `開心露營訂位 ↗`;
    if (c.booking_platform === "FB／Line私訊") return `前往粉專／預約 ↗`;
    return `前往訂位連結 ↗`;
  }

  const IMG_VER = "20261222-0226";
  function withImgVer(u) {
    if (!u || u.includes("?")) return u;
    return `${u}?v=${IMG_VER}`;
  }

  function getRealPhotos(c) {
    if (Array.isArray(c.images?.photos) && c.images.photos.length) {
      return c.images.photos.map(withImgVer);
    }
    if (c.images?.photo && c.images?.has_real_photo) {
      return [withImgVer(c.images.photo)];
    }
    return [];
  }

  function getImagesForCamp(c) {
    const items = [];
    const photos = getRealPhotos(c);
    photos.forEach((src, i) => {
      items.push({
        src,
        label: `${c.name}（${c.region_label}）｜實景照 ${i + 1}/${photos.length}`,
        kind: "photo",
      });
    });
    if (c.images?.info_svg) {
      items.push({
        src: c.images.info_svg,
        label: `${c.name}（海拔 ${c.elevation_m || "—"}m）｜地形與條件標高卡`,
        kind: "svg",
      });
    }
    return items;
  }

  function getCardMediaInfo(c) {
    const photos = getRealPhotos(c);
    const mode = state.toggles.globalSvg
      ? "svg"
      : state.cardMediaMode[c.id] || (photos.length ? "photo" : "svg");
    if (mode === "svg" || !photos.length) {
      return { src: c.images?.info_svg || photos[0] || "", mode: "svg", idx: 0, total: photos.length };
    }
    const rawIdx = Number(state.cardPhotoIdx[c.id] || 0);
    const idx = ((rawIdx % photos.length) + photos.length) % photos.length;
    return { src: photos[idx], mode: "photo", idx, total: photos.length };
  }

  function renderTimedReleaseStrip(c) {
    if (!c.is_timed_release || !c.booking_release_rule) return "";
    return `
      <div class="timed-release-strip">
        <div class="timed-release-title">⏰ 定時開放訂位規則</div>
        <div class="timed-release-body">${esc(c.booking_release_rule)}</div>
      </div>
    `;
  }

  // ---------- Storage & Cloud Sync ----------
  function saveCompareIds() {
    try {
      localStorage.setItem(STORAGE_COMPARE, JSON.stringify(state.compareIds));
    } catch (_) {}
  }

  function loadLocalNotes() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_USER_NOTES) || "{}");
      if (raw && typeof raw === "object") state.userNotes = raw;
      const tokens = JSON.parse(localStorage.getItem(STORAGE_NOTE_TOKENS) || "{}");
      if (tokens && typeof tokens === "object") state.noteTokens = tokens;
      state.nickname = localStorage.getItem(STORAGE_NICKNAME) || "";
    } catch (_) {}
  }

  function saveLocalNotes() {
    try {
      localStorage.setItem(STORAGE_USER_NOTES, JSON.stringify(state.userNotes));
      localStorage.setItem(STORAGE_NOTE_TOKENS, JSON.stringify(state.noteTokens));
      if (state.nickname) localStorage.setItem(STORAGE_NICKNAME, state.nickname);
    } catch (_) {}
  }

  async function fetchPendingCount() {
    const el = $("#header-pending-badge");
    if (!el) return;
    let count = 0;
    try {
      const res = await fetch(`${NOTES_API_BASE}/api/requests?status=pending&t=${Date.now()}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.ok && Array.isArray(data.requests)) {
          count = data.requests.length;
        }
      }
    } catch (_) {}
    el.classList.toggle("has-pending", count > 0);
    el.textContent = count > 0 ? `⏳ 待加入 ${count} 個` : "待加入 0 個";
  }

  async function fetchCloudNotes() {
    try {
      const res = await fetch(`${NOTES_API_BASE}/api/notes?t=${Date.now()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data?.ok || typeof data.notes !== "object") throw new Error("Bad response");
      const merged = {};
      for (const [cid, arr] of Object.entries(data.notes || {})) {
        if (Array.isArray(arr)) merged[cid] = arr.map((n) => ({ ...n, synced: true }));
      }
      state.userNotes = merged;
      state.notesCloudStatus = "online";
      saveLocalNotes();
      renderCatalog();
      if (state.detailId) openDetail(state.detailId);
    } catch (_) {
      state.notesCloudStatus = "offline";
    }
  }

  async function submitCloudNote(campId, type, author, text) {
    const cleanAuthor = author.trim();
    const cleanText = text.trim();
    if (!cleanAuthor || !cleanText) {
      showToast("請填寫暱稱與心得內容");
      return;
    }
    state.nickname = cleanAuthor;
    try {
      const res = await fetch(`${NOTES_API_BASE}/api/notes/${encodeURIComponent(campId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, author: cleanAuthor, text: cleanText }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "送出失敗");
      if (!Array.isArray(state.userNotes[campId])) state.userNotes[campId] = [];
      state.userNotes[campId].push({ ...data.note, synced: true });
      if (data.deleteToken) state.noteTokens[data.note.id] = data.deleteToken;
      saveLocalNotes();
      showToast("已同步儲存至雲端筆記！");
      renderCatalog();
      if (state.detailId === campId) openDetail(campId);
    } catch (err) {
      showToast(`雲端筆記送出失敗：${err.message}`);
    }
  }

  async function deleteCloudNote(campId, noteId) {
    const token = state.noteTokens[noteId] || "";
    try {
      const res = await fetch(`${NOTES_API_BASE}/api/notes/${encodeURIComponent(campId)}/${encodeURIComponent(noteId)}`, {
        method: "DELETE",
        headers: token ? { "X-Note-Token": token } : {},
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "無法刪除");
      state.userNotes[campId] = (state.userNotes[campId] || []).filter((n) => n.id !== noteId);
      delete state.noteTokens[noteId];
      saveLocalNotes();
      showToast("已刪除筆記");
      renderCatalog();
      if (state.detailId === campId) openDetail(campId);
    } catch (err) {
      showToast(err.message);
    }
  }

  // ---------- Background Click Popularity Tracking ----------
  const CLICK_DEDUPE_MS = 10 * 60 * 1000;
  function trackCampClick(campId) {
    if (!campId) return;
    try {
      const key = `camp_click_ts:${campId}`;
      const last = Number(localStorage.getItem(key) || 0);
      const now = Date.now();
      if (now - last < CLICK_DEDUPE_MS) return;
      localStorage.setItem(key, String(now));
    } catch (_) {}
    state.clickCounts[campId] = (Number(state.clickCounts[campId]) || 0) + 1;
    try {
      fetch(`${NOTES_API_BASE}/api/clicks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ camp_id: campId }),
        keepalive: true,
      }).catch(() => {});
    } catch (_) {}
  }

  async function fetchClickCounts() {
    try {
      const res = await fetch(`${NOTES_API_BASE}/api/clicks`);
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.ok && data.clicks && typeof data.clicks === "object") {
        // Merge server counts with any local increments made before fetch returned
        const merged = { ...data.clicks };
        for (const [k, v] of Object.entries(state.clickCounts)) {
          if (Number(v) > (Number(merged[k]) || 0)) merged[k] = Number(v);
        }
        state.clickCounts = merged;
        if (state.sortBy === "popular" && !state.avail.active) {
          renderCatalog();
        }
      }
    } catch (_) {
      // Silently ignore; fallback to default list order
    }
  }

  // ---------- Filtering & Sorting ----------
  function sortCamps(list, sortKey) {
    const arr = [...list];
    const countyRank = (c) => {
      const idx = COUNTY_ORDER.indexOf(c.county);
      return idx === -1 ? 99 : idx;
    };
    switch (sortKey) {
      case "popular":
        return arr.sort(
          (a, b) => (Number(state.clickCounts[b.id]) || 0) - (Number(state.clickCounts[a.id]) || 0) || a.order - b.order
        );
      case "rating-desc":
        return arr.sort((a, b) => (b.rating || 0) - (a.rating || 0) || a.order - b.order);
      case "elev-desc":
        return arr.sort((a, b) => (b.elevation_m || 0) - (a.elevation_m || 0));
      case "elev-asc":
        return arr.sort((a, b) => (a.elevation_m ?? 9999) - (b.elevation_m ?? 9999));
      case "price-asc":
        return arr.sort((a, b) => (a.price_min ?? 99999) - (b.price_min ?? 99999));
      case "price-desc":
        return arr.sort((a, b) => (b.price_min ?? 0) - (a.price_min ?? 0));
      case "north-south":
        return arr.sort((a, b) => countyRank(a) - countyRank(b) || (b.elevation_m || 0) - (a.elevation_m || 0));
      default:
        return arr.sort((a, b) => a.order - b.order);
    }
  }

  // ---------- Live Availability Helpers ----------
  function formatIsoDateLocal(d) {
    const yy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yy}-${mm}-${dd}`;
  }

  function getUpcomingSaturdayIso(weeksAhead = 0) {
    const now = new Date();
    const day = now.getDay(); // 0=Sun..6=Sat
    let addDays = (6 - day + 7) % 7;
    if (addDays === 0) addDays = 7; // if today is Saturday, default next Saturday
    addDays += weeksAhead * 7;
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + addDays);
    return formatIsoDateLocal(target);
  }

  function shortDateMD(iso) {
    if (!iso || iso.length < 10) return iso || "";
    return `${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
  }

  function isAutoCheckableCamp(c) {
    const u = String(c?.booking_url || "");
    return (
      /icamping\.app\/store\//i.test(u) ||
      /easycamp\.com\.tw\/Store_\d+\.html/i.test(u) ||
      /happycamper\.tw\/[a-z0-9_-]+/i.test(u) ||
      /(?:kparung700\.com|ssfarmcamp\.com|genesiscreate0129\.com\.tw)/i.test(u)
    );
  }

  function availSortRank(r, privateFirst) {
    if (!r) return 90;
    if (privateFirst) {
      if (r.status === "private_available") return r.private_kind === "dedicated" ? 1 : 2;
      if (r.status === "manual") return 3;
      if (r.status === "available") return 4;
      if (r.status === "partial") return 5;
      if (r.status === "not_open") return 6;
      if (r.status === "error") return 7;
      return 8; // full
    }
    if (r.status === "available") return 1;
    if (r.status === "private_available") return 2;
    if (r.status === "manual") return 3;
    if (r.status === "partial") return 4;
    if (r.status === "not_open") return 5;
    if (r.status === "error") return 6;
    return 7; // full
  }

  function matchesAvailFilter(r, filterKey) {
    if (!state.avail.active || filterKey === "all") return true;
    const st = r?.status || "manual";
    if (filterKey === "private_only") return st === "private_available";
    if (filterKey === "manual") return st === "manual";
    if (filterKey === "regular_only") return st === "available";
    if (filterKey === "partial") return st === "partial";
    if (filterKey === "full") return st === "full" || st === "not_open" || st === "error";
    return true;
  }

  function buildInquiryMessage(c) {
    const a = state.avail;
    const dTxt = a.checkin ? a.checkin.replace(/-/g, "/") : "近期週末";
    const stayTxt = `${a.nights + 1}天${a.nights}夜`;
    const privTxt = a.privateFirst ? `（或適合 ${a.tents} 帳的獨立包區）` : "";
    return `您好！請問「${c.name}」在 ${dTxt}（${stayTxt}）還有 ${a.tents} 帳空位${privTxt}可以預訂嗎？謝謝！`;
  }

  function renderAvailCardStrip(c) {
    if (!state.avail.active) return "";
    const r = state.avail.results[c.id];
    if (!r) {
      return `
        <div class="avail-card-strip avail-manual">
          <div class="avail-card-top">
            <span class="avail-card-badge">⏳ 查詢中...</span>
            <span class="avail-card-meta">${esc(shortDateMD(state.avail.checkin))}・${state.avail.tents}帳</span>
          </div>
        </div>
      `;
    }

    const stayLabel = `${shortDateMD(state.avail.checkin)}（${state.avail.nights}晚・${state.avail.tents}帳）`;
    let cls = "avail-manual";
    let icon = "📞";
    if (r.status === "private_available") {
      cls = "avail-private";
      icon = r.private_kind === "dedicated" ? "🏆" : "🏕️";
    } else if (r.status === "available") {
      cls = "avail-ok";
      icon = "✅";
    } else if (r.status === "partial") {
      cls = "avail-partial";
      icon = "🟡";
    } else if (r.status === "full") {
      cls = "avail-full";
      icon = "❌";
    } else if (r.status === "not_open") {
      cls = "avail-not-open";
      icon = "🔒";
    } else if (r.status === "error") {
      cls = "avail-error";
      icon = "⚠️";
    }

    const copyBtn =
      r.status === "manual"
        ? `<div class="avail-card-actions"><button type="button" class="btn btn-xs btn-soft" data-copy-inquiry="${esc(c.id)}">📋 複製問空位訊息（帶日期與帳數）</button></div>`
        : "";

    return `
      <div class="avail-card-strip ${cls}">
        <div class="avail-card-top">
          <span class="avail-card-badge">${icon} ${esc(r.status_label || "")}</span>
          <span class="avail-card-meta">${esc(stayLabel)}｜${esc(r.source_platform || "")}</span>
        </div>
        <div class="avail-card-summary">${esc(r.summary || "")}</div>
        ${copyBtn}
      </div>
    `;
  }

  function renderAvailSummaryBar() {
    const bar = $("#avail-summary-bar");
    const clearBtn = $("#avail-clear-btn");
    if (!bar) return;
    if (!state.avail.active) {
      bar.style.display = "none";
      if (clearBtn) clearBtn.style.display = "none";
      return;
    }
    if (clearBtn) clearBtn.style.display = "inline-flex";

    const vals = state.camps.map((c) => state.avail.results[c.id]).filter(Boolean);
    const cntPrivate = vals.filter((r) => r.status === "private_available").length;
    const cntManual = vals.filter((r) => r.status === "manual").length;
    const cntRegular = vals.filter((r) => r.status === "available").length;
    const cntPartial = vals.filter((r) => r.status === "partial").length;
    const cntFull = vals.filter((r) => r.status === "full" || r.status === "not_open" || r.status === "error").length;

    const pills = [
      { key: "all", label: `全部排序 (${state.camps.length})` },
      { key: "private_only", label: `🏆 獨立包區／可包區有位 (${cntPrivate})` },
      { key: "manual", label: `📞 需向營主確認 (${cntManual})` },
      { key: "regular_only", label: `✅ 散帳有位 (${cntRegular})` },
      { key: "partial", label: `🟡 剩餘帳數不足 (${cntPartial})` },
      { key: "full", label: `❌ 已滿／未開放 (${cntFull})` },
    ];

    const timeStr = state.avail.checkedAt
      ? new Date(state.avail.checkedAt).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })
      : "";

    bar.style.display = "flex";
    bar.innerHTML = `
      <div class="avail-summary-pills" id="avail-filter-pills">
        ${pills
          .map(
            (p) =>
              `<button type="button" class="pill ${state.avail.filter === p.key ? "active" : ""}" data-avail-filter="${p.key}">${esc(p.label)}</button>`
          )
          .join("")}
      </div>
      <div class="avail-summary-note">
        查詢條件：<strong>${esc(state.avail.checkin)}</strong> 入住（${state.avail.nights + 1}天${state.avail.nights}夜）、需求 <strong>${state.avail.tents} 帳</strong>${state.avail.privateFirst ? "、<strong>包區優先排序</strong>" : ""}${timeStr ? `｜即時查詢於 ${timeStr}（實際庫存以各平台結帳頁為準）` : ""}
      </div>
    `;
  }

  async function runAvailabilitySearch() {
    if (state.avail.loading) return;
    const checkin = ($("#avail-date")?.value || "").trim();
    const nights = Math.max(1, parseInt($("#avail-nights")?.value || "1", 10) || 1);
    const tents = Math.max(1, parseInt($("#avail-tents")?.value || "3", 10) || 3);
    const privateFirst = Boolean($("#avail-private-first")?.checked);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkin)) {
      showToast("請先選擇預計入住日期");
      return;
    }

    const searchBtn = $("#avail-search-btn");
    const progWrap = $("#avail-progress-wrap");
    const progFill = $("#avail-progress-fill");
    const progText = $("#avail-progress-text");

    state.avail.active = true;
    state.avail.loading = true;
    state.avail.checkin = checkin;
    state.avail.nights = nights;
    state.avail.tents = tents;
    state.avail.privateFirst = privateFirst;
    state.avail.filter = "all";
    state.avail.results = {};
    state.avail.checkedAt = null;

    // Immediately classify non-online camps as manual
    const onlineCamps = [];
    for (const c of state.camps) {
      if (isAutoCheckableCamp(c)) {
        onlineCamps.push({
          id: c.id,
          booking_platform: c.booking_platform,
          booking_url: c.booking_url,
        });
      } else {
        state.avail.results[c.id] = {
          id: c.id,
          status: "manual",
          status_label: "需向營主確認",
          summary: `${c.booking_platform}（${c.booking_contact || "請洽營主"}）無公開即時空位 API，可點下方按鈕複製問位訊息`,
          source_platform: c.booking_platform || "手動確認",
          deep_link: c.booking_url || c.intro_url || "",
        };
      }
    }

    if (searchBtn) {
      searchBtn.disabled = true;
      searchBtn.textContent = "查詢中...";
    }
    if (progWrap) progWrap.style.display = "flex";
    if (progFill) progFill.style.width = "8%";
    if (progText) progText.textContent = `正在連線查詢 ${onlineCamps.length} 個線上訂位營區（0 / ${onlineCamps.length}）...`;
    renderAvailSummaryBar();
    renderCatalog();

    // Query online camps in batches of 6 (stays safely under Worker subrequest limits)
    const BATCH_SIZE = 6;
    let doneCount = 0;
    try {
      for (let i = 0; i < onlineCamps.length; i += BATCH_SIZE) {
        const batch = onlineCamps.slice(i, i + BATCH_SIZE);
        try {
          const resp = await fetch(`${NOTES_API_BASE}/api/availability`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ checkin, nights, tents, privateFirst, camps: batch }),
          });
          const data = await resp.json().catch(() => null);
          if (resp.ok && data?.ok && Array.isArray(data.results)) {
            for (const r of data.results) {
              state.avail.results[r.id] = r;
            }
          } else {
            for (const b of batch) {
              state.avail.results[b.id] = {
                id: b.id,
                status: "error",
                status_label: "查詢失敗",
                summary: data?.error || "雲端查詢逾時，請直接開啟訂位頁確認",
                source_platform: b.booking_platform,
                deep_link: b.booking_url,
              };
            }
          }
        } catch {
          for (const b of batch) {
            state.avail.results[b.id] = {
              id: b.id,
              status: "error",
              status_label: "網路逾時",
              summary: "連線逾時，請直接點擊訂位頁查看即時空位",
              source_platform: b.booking_platform,
              deep_link: b.booking_url,
            };
          }
        }
        doneCount = Math.min(onlineCamps.length, doneCount + batch.length);
        const pct = Math.round((doneCount / Math.max(1, onlineCamps.length)) * 100);
        if (progFill) progFill.style.width = `${pct}%`;
        if (progText) progText.textContent = `已即時查詢 ${doneCount} / ${onlineCamps.length} 個線上訂位營區...`;
        renderAvailSummaryBar();
        renderCatalog();
      }
      state.avail.checkedAt = new Date().toISOString();
      const availCnt = Object.values(state.avail.results).filter(
        (r) => r.status === "private_available" || r.status === "available"
      ).length;
      const privCnt = Object.values(state.avail.results).filter((r) => r.status === "private_available").length;
      showToast(`查位完成！找到 ${availCnt} 家有位（其中 ${privCnt} 家可包區），已依包區優先排序`);
    } finally {
      state.avail.loading = false;
      if (searchBtn) {
        searchBtn.disabled = false;
        searchBtn.textContent = "🔍 重新查空位";
      }
      if (progWrap) progWrap.style.display = "none";
      renderAvailSummaryBar();
      renderCatalog();
    }
  }

  function clearAvailabilitySearch() {
    state.avail.active = false;
    state.avail.filter = "all";
    state.avail.results = {};
    state.avail.checkedAt = null;
    const searchBtn = $("#avail-search-btn");
    if (searchBtn) searchBtn.textContent = "🔍 連線查空位";
    renderAvailSummaryBar();
    renderCatalog();
  }

  function renderQuickWeekendButtons() {
    const wrap = $("#avail-quick-dates");
    if (!wrap) return;
    const opts = [
      { label: "近期週六", iso: getUpcomingSaturdayIso(0) },
      { label: "下週六", iso: getUpcomingSaturdayIso(1) },
      { label: "3週後週六", iso: getUpcomingSaturdayIso(3) },
    ];
    wrap.innerHTML = opts
      .map(
        (o) =>
          `<button type="button" class="pill" data-quick-date="${o.iso}">${esc(o.label)} ${shortDateMD(o.iso)}</button>`
      )
      .join("");
  }

  function getFilteredCamps() {
    const q = state.search.trim().toLowerCase();
    const filtered = state.camps.filter((c) => {
      if (state.avail.active && !matchesAvailFilter(state.avail.results[c.id], state.avail.filter)) {
        return false;
      }
      if (state.county !== "全部" && c.county !== state.county) return false;
      if (state.platform !== "全部" && c.booking_platform !== state.platform) return false;
      if (state.toggles.ratedOnly && !(c.rating > 0)) return false;
      if (state.toggles.easyBook && c.booking_difficulty_code !== "easy") return false;
      if (state.selectedTags.size > 0) {
        const tags = new Set(c.feature_tags || []);
        for (const reqTag of state.selectedTags) {
          if (!tags.has(reqTag)) return false;
        }
      }
      if (q) {
        const notesTxt = (state.userNotes[c.id] || []).map((n) => `${n.author} ${n.text}`).join(" ");
        const availTxt = state.avail.active ? (state.avail.results[c.id]?.summary || "") : "";
        const hay = [
          c.name,
          c.county,
          c.district,
          c.address,
          (c.feature_tags || []).join(" "),
          c.feature_summary,
          c.tree_landscape,
          c.terrain_layout,
          c.recommended_zones,
          c.ground_surface,
          c.parking_mode,
          c.price_detail,
          c.booking_platform,
          c.booking_method,
          c.booking_guide,
          c.camp_rules,
          c.facilities,
          c.road_access,
          c.user_pros,
          c.user_cons,
          c.notes,
          notesTxt,
          availTxt,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = sortCamps(filtered, state.sortBy);
    if (state.avail.active) {
      return sorted.sort((a, b) => {
        const ra = availSortRank(state.avail.results[a.id], state.avail.privateFirst);
        const rb = availSortRank(state.avail.results[b.id], state.avail.privateFirst);
        return ra - rb;
      });
    }
    return sorted;
  }

  function hasActiveFilters() {
    return (
      state.search.trim() !== "" ||
      state.county !== "全部" ||
      state.platform !== "全部" ||
      state.selectedTags.size > 0 ||
      state.toggles.ratedOnly ||
      state.toggles.easyBook
    );
  }

  // ---------- Render Controls ----------
  function renderCountyPills() {
    const counts = { 全部: state.camps.length };
    for (const c of state.camps) {
      counts[c.county] = (counts[c.county] || 0) + 1;
    }
    const counties = COUNTY_ORDER.filter((k) => k === "全部" || counts[k]);
    $("#county-pills").innerHTML = counties
      .map(
        (ct) =>
          `<button class="pill ${state.county === ct ? "active" : ""}" data-county="${esc(ct)}" type="button">${esc(ct)} <span style="opacity:0.75;">${counts[ct]}</span></button>`
      )
      .join("");
  }

  function renderFeatureTagPills() {
    const tagCounts = {};
    for (const c of state.camps) {
      for (const t of c.feature_tags || []) {
        tagCounts[t] = (tagCounts[t] || 0) + 1;
      }
    }
    $("#feature-tag-pills").innerHTML = FEATURE_DEFS.filter((f) => tagCounts[f.key] > 0)
      .map((f) => {
        const active = state.selectedTags.has(f.key);
        return `<button class="pill ${active ? "tag-active" : ""}" data-ftag="${esc(f.key)}" type="button">${f.icon} ${esc(f.key)} <span style="opacity:0.75;">${tagCounts[f.key]}</span></button>`;
      })
      .join("");
  }

  function updateCompareBadge() {
    const cnt = state.compareIds.length;
    const el = $("#count-compare");
    if (el) {
      el.textContent = String(cnt);
      el.style.display = cnt > 0 ? "inline-flex" : "none";
    }
  }

  // ---------- Render View 1: Catalog ----------
  function renderNotesDrawer(c) {
    const isOpen = Boolean(state.openNotesCards[c.id]);
    const cloudList = state.userNotes[c.id] || [];
    const totalCount = cloudList.length + (c.user_pros ? 1 : 0) + (c.user_cons ? 1 : 0);
    const draftType = state.noteDraftType[c.id] || "pro";

    const itemsHtml = [];
    if (c.user_pros) {
      itemsHtml.push(`<div class="note-item pro"><div><strong>＋ 亮點</strong>：${esc(c.user_pros)}</div></div>`);
    }
    if (c.user_cons) {
      itemsHtml.push(`<div class="note-item con"><div><strong>－ 注意</strong>：${esc(c.user_cons)}</div></div>`);
    }
    for (const n of cloudList) {
      const canDel = Boolean(state.noteTokens[n.id]);
      itemsHtml.push(`
        <div class="note-item ${n.type === "con" ? "con" : "pro"}">
          <div><strong>${n.type === "con" ? "－" : "＋"} ${esc(n.author)}</strong>：${esc(n.text)}</div>
          ${canDel ? `<button class="note-del-btn" data-del-note="${esc(c.id)}|${esc(n.id)}" title="刪除自己的筆記">×</button>` : ""}
        </div>
      `);
    }

    return `
      <div class="notes-drawer">
        <button class="notes-toggle-btn" data-toggle-notes="${esc(c.id)}" type="button">
          <span>💬 優缺點與實露筆記（${totalCount}）</span>
          <span>${isOpen ? "收合 ▲" : "展開／留言 ▼"}</span>
        </button>
        ${
          isOpen
            ? `<div class="notes-panel">
                ${itemsHtml.join("") || '<div style="color:var(--ink-muted);">尚無筆記，歡迎搶頭香分享實露心得！</div>'}
                <form class="note-form" data-note-form="${esc(c.id)}">
                  <div class="note-form-row">
                    <button type="button" class="btn btn-xs ${draftType === "pro" ? "btn-primary" : ""}" data-note-type="${esc(c.id)}|pro">＋ 優點</button>
                    <button type="button" class="btn btn-xs ${draftType === "con" ? "btn-clay" : ""}" data-note-type="${esc(c.id)}|con">－ 缺點／注意</button>
                    <input type="text" name="author" placeholder="你的暱稱" maxlength="24" value="${esc(state.nickname)}" required />
                  </div>
                  <div class="note-form-row">
                    <input type="text" name="text" placeholder="寫下露營體驗、路況、衛浴或搶位心得（免登入即時同步）..." maxlength="240" required />
                    <button type="submit" class="btn btn-xs btn-primary">送出</button>
                  </div>
                </form>
              </div>`
            : ""
        }
      </div>
    `;
  }

  function renderCatalog() {
    const list = getFilteredCamps();
    const grid = $("#catalog-grid");
    const resetBtn = $("#reset-filters-btn");
    if (resetBtn) resetBtn.style.display = hasActiveFilters() ? "inline-flex" : "none";

    const activeTagText = state.selectedTags.size ? `（特色：${Array.from(state.selectedTags).join("＋")}）` : "";
    $("#filter-summary").textContent = `符合條件 ${list.length} ／ 全部 ${state.camps.length} 個營地${activeTagText}`;

    if (list.length === 0) {
      grid.innerHTML = `
        <div class="empty-state" style="grid-column:1/-1;">
          <h3 style="margin:0 0 6px;color:var(--ink);">沒有同時符合目前所有條件的營地</h3>
          <p style="margin:0 0 12px;font-size:0.86rem;">可以試著減少一兩個複選特色標籤，或按下方按鈕重設篩選。</p>
          <button class="btn btn-primary btn-sm" id="empty-reset-btn" type="button">重設全部篩選</button>
        </div>
      `;
      return;
    }

    grid.innerHTML = list
      .map((c) => {
        const media = getCardMediaInfo(c);
        const isCompared = state.compareIds.includes(c.id);
        const ratingBadge = c.rating > 0 ? `<span class="badge badge-star">★ ${c.rating}.0</span>` : "";
        const availRes = state.avail.active ? state.avail.results[c.id] : null;
        const bookHref = (availRes && availRes.deep_link) || c.booking_url || c.intro_url || "#";
        const isTel = bookHref.startsWith("tel:");
        const bookBtnLabel =
          availRes && (availRes.status === "private_available" || availRes.status === "available")
            ? `前往訂位（${shortDateMD(state.avail.checkin)}）↗`
            : bookingActionLabel(c);

        const photoCarouselHtml =
          media.mode === "photo" && media.total > 1
            ? `
              <button type="button" class="media-nav-btn media-nav-prev" data-photo-step="${esc(c.id)}|-1" aria-label="上一張實景照">‹</button>
              <button type="button" class="media-nav-btn media-nav-next" data-photo-step="${esc(c.id)}|1" aria-label="下一張實景照">›</button>
              <span class="media-photo-count">📷 ${media.idx + 1}/${media.total}</span>
            `
            : "";

        return `
          <article class="camp-card ${isCompared ? "is-compared" : ""}" data-id="${esc(c.id)}">
            <div class="card-media ${media.mode === "svg" ? "is-svg" : ""}" data-open-lightbox="${esc(c.id)}">
              <div class="media-status">
                <span class="badge badge-region">${esc(c.region_label)}</span>
                <span class="badge badge-elev">⛰️ ${c.elevation_m ? `${c.elevation_m.toLocaleString()}m` : "—"}</span>
                ${ratingBadge}
                ${statusAlertBadge(c)}
              </div>
              <div class="media-toggle">
                <button type="button" class="${media.mode === "photo" ? "active" : ""}" data-media-switch="${esc(c.id)}|photo">實景${media.total > 1 ? `(${media.total})` : ""}</button>
                <button type="button" class="${media.mode === "svg" ? "active" : ""}" data-media-switch="${esc(c.id)}|svg">地形卡</button>
              </div>
              ${photoCarouselHtml}
              <img src="${esc(media.src)}" alt="${esc(c.name)}" loading="lazy" />
              <span class="media-zoom-hint">點圖放大</span>
            </div>

            <div class="card-body">
              <div class="card-head-row">
                <h2 class="card-title">${esc(c.name)}</h2>
                ${diffBadge(c)}
              </div>

              <div class="card-tags">
                ${(c.feature_tags || []).map(renderFeatureTag).join("")}
              </div>

              ${renderAvailCardStrip(c)}
              ${renderTimedReleaseStrip(c)}

              <p class="card-summary">${esc(c.feature_summary)}</p>

              <div class="spec-mini-grid">
                <div class="spec-mini-item">
                  <span class="spec-mini-label">帳位價位</span>
                  <span class="spec-mini-val" title="${esc(c.price_detail)}">${esc(c.price_short)}</span>
                </div>
                <div class="spec-mini-item">
                  <span class="spec-mini-label">優質包區／推薦區</span>
                  <span class="spec-mini-val" title="${esc(c.recommended_zones)}">${esc(c.recommended_zones || "依營主安排")}</span>
                </div>
                <div class="spec-mini-item">
                  <span class="spec-mini-label">地面與停車</span>
                  <span class="spec-mini-val" title="${esc(c.ground_surface)}・${esc(c.parking_mode)}">${esc(c.ground_surface)}・${c.is_car_separated ? "人車分離" : "可近車"}</span>
                </div>
                <div class="spec-mini-item">
                  <span class="spec-mini-label">進退場／安靜</span>
                  <span class="spec-mini-val" title="${esc(c.checkin_checkout)}">${esc(c.quiet_hours || "22:00 管制")}</span>
                </div>
              </div>

              <div class="booking-strip">
                <div class="booking-strip-top">
                  <span class="booking-method-text" title="${esc(c.booking_method)}">📅 ${esc(c.booking_platform)}｜${esc(c.booking_contact)}</span>
                </div>
                <div class="rules-hint-line" title="${esc(c.camp_rules)}">📋 ${esc((c.booking_guide || c.camp_rules || "").replace(/\n/g, " "))}</div>
                <div class="booking-strip-actions">
                  <a class="btn btn-xs btn-primary" href="${esc(bookHref)}" ${isTel ? "" : 'target="_blank" rel="noopener noreferrer"'}>
                    ${bookBtnLabel}
                  </a>
                  <button class="btn btn-xs btn-soft" type="button" data-open-detail="${esc(c.id)}|rules">
                    📋 守則與訂位介紹
                  </button>
                </div>
              </div>

              ${renderNotesDrawer(c)}

              <div class="card-footer">
                <button class="btn btn-sm" type="button" data-open-detail="${esc(c.id)}|top">完整介紹</button>
                <button class="btn btn-sm ${isCompared ? "btn-primary" : ""}" type="button" data-toggle-compare="${esc(c.id)}">
                  ${isCompared ? "✓ 已加入比較" : "＋ 加入比較"}
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  }

  // ---------- Render View 2: Side-by-Side Compare ----------
  function renderCompare() {
    // Ensure 2-4 valid IDs
    state.compareIds = state.compareIds.filter((id) => Boolean(getCamp(id)));
    if (state.compareIds.length < 2) {
      state.compareIds = ["papa-story", "niuping-spring", "qingjing-farm", "genesis-create"].filter((id) => getCamp(id)).slice(0, 4);
      saveCompareIds();
    }
    updateCompareBadge();

    const selected = state.compareIds.map(getCamp).filter(Boolean);
    $("#add-slot-btn").disabled = selected.length >= 4;

    // Slots selector
    const optionsHtml = state.camps
      .map((c) => `<option value="${esc(c.id)}">[${esc(c.region_label)}] ${esc(c.name)} (${c.elevation_m || "—"}m)</option>`)
      .join("");
    $("#compare-slots").innerHTML = selected
      .map(
        (c, idx) => `
        <div class="compare-slot">
          <span class="slot-num">${idx + 1}</span>
          <select data-slot-idx="${idx}" aria-label="比較營地 ${idx + 1}">
            ${optionsHtml.replace(`value="${esc(c.id)}"`, `value="${esc(c.id)}" selected`)}
          </select>
          ${selected.length > 2 ? `<button class="slot-remove" data-remove-slot="${idx}" title="移除此欄">×</button>` : ""}
        </div>
      `
      )
      .join("");

    // Scale Bars (Elevation, Price, Rating)
    const maxElev = Math.max(...selected.map((c) => c.elevation_m || 0), 100);
    const minPrice = Math.min(...selected.map((c) => c.price_min ?? 99999));
    const maxPrice = Math.max(...selected.map((c) => c.price_min || 0), 1000);

    const elevRows = selected
      .map((c) => {
        const val = c.elevation_m || 0;
        const pct = Math.max(12, Math.round((val / maxElev) * 100));
        const isBest = val === maxElev && val > 0;
        return `
          <div class="scale-row">
            <div class="scale-row-head">
              <div class="scale-name-wrap">
                <span class="scale-name">${esc(c.name)}</span>
                ${isBest ? '<span class="best-pill">最高避暑</span>' : ""}
              </div>
              <span class="scale-val mono">${val ? `${val.toLocaleString()} m` : "—"}</span>
            </div>
            <div class="scale-track"><div class="scale-fill ${isBest ? "is-best" : ""}" style="width:${pct}%"></div></div>
          </div>
        `;
      })
      .join("");

    const priceRows = selected
      .map((c) => {
        const val = c.price_min ?? 0;
        const pct = Math.max(15, Math.round((val / maxPrice) * 100));
        const isBest = val === minPrice && val > 0;
        return `
          <div class="scale-row">
            <div class="scale-row-head">
              <div class="scale-name-wrap">
                <span class="scale-name">${esc(c.name)}</span>
                ${isBest ? '<span class="best-pill">最省荷包</span>' : ""}
              </div>
              <span class="scale-val mono">${val ? `NT$${val.toLocaleString()}` : "—"}</span>
            </div>
            <div class="scale-track"><div class="scale-fill ${isBest ? "is-best" : ""}" style="width:${pct}%"></div></div>
          </div>
        `;
      })
      .join("");

    const tagCountMax = Math.max(...selected.map((c) => (c.feature_tags || []).length), 1);
    const featRows = selected
      .map((c) => {
        const cnt = (c.feature_tags || []).length;
        const pct = Math.max(16, Math.round((cnt / tagCountMax) * 100));
        const isBest = cnt === tagCountMax;
        return `
          <div class="scale-row">
            <div class="scale-row-head">
              <div class="scale-name-wrap">
                <span class="scale-name">${esc(c.name)}</span>
                ${isBest ? '<span class="best-pill">特色最豐富</span>' : ""}
              </div>
              <span class="scale-val mono">${cnt} 項特色</span>
            </div>
            <div class="scale-track"><div class="scale-fill ${isBest ? "is-best" : ""}" style="width:${pct}%"></div></div>
          </div>
        `;
      })
      .join("");

    $("#compare-scale-wrap").innerHTML = `
      <div class="scale-card">
        <h3>關鍵指標視覺對比</h3>
        <div class="scale-grid">
          <div class="scale-group"><div class="scale-group-title">⛰️ 海拔高度（越高越避暑）</div>${elevRows}</div>
          <div class="scale-group"><div class="scale-group-title">💰 每帳最低價（NT$）</div>${priceRows}</div>
          <div class="scale-group"><div class="scale-group-title">🌲 營地特色豐富度</div>${featRows}</div>
        </div>
      </div>
    `;

    // Comparison Table
    const sections = [
      {
        title: "一、營地特色與環境（核心比較）",
        rows: [
          { label: "營地特色標籤", fn: (c) => `<div class="card-tags">${(c.feature_tags || []).map(renderFeatureTag).join("")}</div>`, raw: (c) => (c.feature_tags || []).join(",") },
          { label: "精華特色摘要", fn: (c) => esc(c.feature_summary), raw: (c) => c.feature_summary },
          { label: "林相與景觀", fn: (c) => esc(c.tree_landscape), raw: (c) => c.tree_landscape },
          { label: "地形與分區特色", fn: (c) => esc(c.terrain_layout), raw: (c) => c.terrain_layout },
          { label: "地面鋪面", fn: (c) => esc(c.ground_surface), raw: (c) => c.ground_surface },
          { label: "車輛停放／搬運", fn: (c) => esc(c.parking_mode), raw: (c) => c.parking_mode },
        ],
      },
      {
        title: "二、地點、海拔與價位包區",
        rows: [
          { label: "縣市地區／海拔", fn: (c) => `<strong>${esc(c.region_label)}</strong>・⛰️ ${c.elevation_m ? `${c.elevation_m.toLocaleString()} m` : "—"}<div style="font-size:0.76rem;color:var(--ink-muted);margin-top:2px;">${esc(c.address)}</div>`, raw: (c) => `${c.region_label} ${c.elevation_m}` },
          { label: "團隊評級／狀態", fn: (c) => `${c.rating > 0 ? `<span class="badge badge-star">★ ${c.rating}.0</span>` : "待探訪"} ${statusAlertBadge(c)}`, raw: (c) => `${c.rating} ${c.status}` },
          { label: "優質包區／推薦區", fn: (c) => nl2br(c.recommended_zones || "—"), raw: (c) => c.recommended_zones },
          { label: "帳位價位明細", fn: (c) => `<strong>${esc(c.price_short)}</strong><div style="font-size:0.78rem;color:var(--ink-secondary);margin-top:2px;">${esc(c.price_detail)}</div>`, raw: (c) => c.price_detail },
          { label: "夜衝規定與費用", fn: (c) => esc(c.night_camp_price || "依營區公告"), raw: (c) => c.night_camp_price },
          { label: "大帳／營位提醒", fn: (c) => esc(c.large_tent_note || "—"), raw: (c) => c.large_tent_note },
        ],
      },
      {
        title: "三、訂位方式、連結與搶位資訊",
        rows: [
          { label: "搶位難度", fn: (c) => diffBadge(c), raw: (c) => c.booking_difficulty },
          { label: "訂位方式與聯絡", fn: (c) => `<strong>${esc(c.booking_platform)}</strong><div style="margin-top:3px;">${esc(c.booking_method)}</div>`, raw: (c) => c.booking_method },
          {
            label: "直接訂位連結",
            fn: (c) => {
              const u = c.booking_url || c.intro_url;
              return u
                ? `<a class="btn btn-xs btn-primary" href="${esc(u)}" ${u.startsWith("tel:") ? "" : 'target="_blank" rel="noopener noreferrer"'}>${bookingActionLabel(c)}</a>`
                : "—";
            },
            raw: (c) => c.booking_url,
          },
          { label: "營區訂位介紹", fn: (c) => nl2br(c.booking_guide || "—"), raw: (c) => c.booking_guide },
        ],
      },
      {
        title: "四、營區公告守則與路況設施",
        rows: [
          { label: "進場／退場時間", fn: (c) => esc(c.checkin_checkout || "—"), raw: (c) => c.checkin_checkout },
          { label: "安靜時段／寵物", fn: (c) => `<div>🔇 ${esc(c.quiet_hours || "—")}</div><div style="margin-top:3px;">🐾 ${esc(c.pet_policy || "—")}</div>`, raw: (c) => `${c.quiet_hours} ${c.pet_policy}` },
          { label: "營區公告守則", fn: (c) => nl2br(c.camp_rules || "—"), raw: (c) => c.camp_rules },
          { label: "衛浴與設施", fn: (c) => esc(c.facilities || "—"), raw: (c) => c.facilities },
          { label: "路況與車程提醒", fn: (c) => esc(c.road_access || "—"), raw: (c) => c.road_access },
          {
            label: "參考連結",
            fn: (c) => `
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${c.rules_url ? `<a class="btn btn-xs" href="${esc(c.rules_url)}" target="_blank" rel="noopener noreferrer">守則原頁 ↗</a>` : ""}
                ${c.map_url ? `<a class="btn btn-xs" href="${esc(c.map_url)}" target="_blank" rel="noopener noreferrer">Google 地圖 ↗</a>` : ""}
              </div>`,
            raw: (c) => c.rules_url,
          },
        ],
      },
    ];

    const thead = `
      <thead>
        <tr>
          <th class="row-label">比較項目</th>
          ${selected
            .map(
              (c) => `
            <th style="min-width:210px;">
              <img class="compare-thumb ${c.images?.has_real_photo ? "" : "is-svg"}" src="${esc(c.images?.photo || c.images?.info_svg)}" alt="${esc(c.name)}" data-open-lightbox="${esc(c.id)}" />
              <div style="font-size:0.95rem;font-weight:700;color:var(--ink);">${esc(c.name)}</div>
              <div style="font-size:0.76rem;color:var(--ink-muted);margin-top:2px;">${esc(c.region_label)}・${c.elevation_m ? `${c.elevation_m}m` : "—"}・${esc(c.price_short)}</div>
            </th>`
            )
            .join("")}
        </tr>
      </thead>
    `;

    let tbody = "";
    for (const sec of sections) {
      const visibleRows = sec.rows.filter((r) => {
        if (!state.diffOnly) return true;
        const vals = new Set(selected.map((c) => String(r.raw(c) || "").trim()));
        return vals.size > 1;
      });
      if (!visibleRows.length) continue;
      tbody += `<tr class="section-row"><td colspan="${selected.length + 1}">${esc(sec.title)}</td></tr>`;
      for (const r of visibleRows) {
        tbody += `<tr><td class="row-label">${esc(r.label)}</td>${selected.map((c) => `<td>${r.fn(c)}</td>`).join("")}</tr>`;
      }
    }

    $("#compare-table-wrap").innerHTML = `<table class="compare-table">${thead}<tbody>${tbody}</tbody></table>`;
  }

  // ---------- Render View 3: Full Matrix Table ----------
  function renderMatrix() {
    const list = sortCamps(state.camps, state.matrixSortBy);
    const rowsHtml = list
      .map((c) => {
        const u = c.booking_url || c.intro_url || "#";
        const isTel = u.startsWith("tel:");
        return `
          <tr>
            <td class="sticky-col">
              <div style="font-size:0.88rem;color:var(--ink);">${esc(c.name)}</div>
              <div style="font-size:0.74rem;color:var(--ink-muted);font-weight:500;">${esc(c.region_label)}・⛰️ ${c.elevation_m || "—"}m ${c.rating > 0 ? `・★${c.rating}` : ""}</div>
              ${statusAlertBadge(c)}
            </td>
            <td style="min-width:210px;"><div class="card-tags">${(c.feature_tags || []).map(renderFeatureTag).join("")}</div></td>
            <td style="min-width:110px;">${diffBadge(c)}</td>
            <td style="min-width:130px;"><strong>${esc(c.price_short)}</strong><div style="font-size:0.75rem;color:var(--ink-muted);margin-top:2px;">夜衝：${esc(c.night_camp_price || "依公告")}</div></td>
            <td style="min-width:180px;">${nl2br(c.recommended_zones || "—")}</td>
            <td style="min-width:125px;">${esc(c.ground_surface)}<div style="font-size:0.75rem;color:var(--ink-muted);margin-top:2px;">${esc(c.parking_mode)}</div></td>
            <td style="min-width:185px;">
              <div><strong>${esc(c.booking_platform)}</strong></div>
              <div style="font-size:0.76rem;color:var(--ink-secondary);margin:2px 0 6px;">${esc(c.booking_contact)}</div>
              <a class="btn btn-xs btn-primary" href="${esc(u)}" ${isTel ? "" : 'target="_blank" rel="noopener noreferrer"'}>${bookingActionLabel(c)}</a>
            </td>
            <td style="min-width:260px;font-size:0.78rem;line-height:1.5;">
              <div><strong>進退場：</strong>${esc(c.checkin_checkout)}</div>
              <div style="margin-top:3px;"><strong>守則：</strong>${esc((c.camp_rules || "").replace(/\n/g, " ").slice(0, 120))}…</div>
              <button class="btn btn-xs btn-soft" style="margin-top:6px;" type="button" data-open-detail="${esc(c.id)}|rules">查看完整守則</button>
            </td>
          </tr>
        `;
      })
      .join("");

    $("#matrix-table-wrap").innerHTML = `
      <table class="matrix-table">
        <thead>
          <tr>
            <th class="sticky-col">營地名稱／地區海拔</th>
            <th>營地特色標籤</th>
            <th>搶位熱度</th>
            <th>價位與夜衝</th>
            <th>優質包區／推薦區</th>
            <th>地面與停車</th>
            <th>訂位方式與連結</th>
            <th>營區公告守則摘要</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  }

  // ---------- Detail Modal ----------
  function openDetail(campId, focusSection = "top") {
    const c = getCamp(campId);
    if (!c) return;
    state.detailId = campId;
    const isCompared = state.compareIds.includes(c.id);
    const modal = $("#detail-modal");
    const bookHref = c.booking_url || c.intro_url || "#";
    const isTel = bookHref.startsWith("tel:");

    $("#detail-kicker").innerHTML = `
      <span class="badge badge-region">${esc(c.region_label)}</span>
      <span class="badge badge-elev">⛰️ 海拔 ${c.elevation_m ? `${c.elevation_m.toLocaleString()}m` : "—"}（${esc(c.elevation_band)}）</span>
      ${c.rating > 0 ? `<span class="badge badge-star">★ ${c.rating}.0 團隊推薦</span>` : ""}
      ${diffBadge(c)}
      ${statusAlertBadge(c)}
    `;
    $("#detail-title").textContent = c.name;

    const cmpBtn = $("#detail-compare-btn");
    cmpBtn.textContent = isCompared ? "✓ 已加入比較" : "＋ 加入比較";
    cmpBtn.className = `btn btn-sm ${isCompared ? "btn-clay" : "btn-primary"}`;

    const realPhotos = getRealPhotos(c);
    const showingSvg = state.detailMedia === "svg" || !realPhotos.length;
    const safeIdx = realPhotos.length
      ? ((state.detailPhotoIdx % realPhotos.length) + realPhotos.length) % realPhotos.length
      : 0;
    const imgSrc = showingSvg ? c.images?.info_svg : realPhotos[safeIdx];

    const thumbStripHtml =
      realPhotos.length > 1
        ? `<div class="detail-thumb-strip" role="list" aria-label="營區多角度實景照片">
            ${realPhotos
              .map(
                (src, i) => `
              <button type="button" class="detail-thumb ${!showingSvg && i === safeIdx ? "active" : ""}" data-detail-photo="${i}" aria-label="切換至第 ${i + 1} 張實景照">
                <img src="${esc(src)}" alt="${esc(c.name)} 實景 ${i + 1}" loading="lazy" />
              </button>`
              )
              .join("")}
            ${
              c.images?.info_svg
                ? `<button type="button" class="detail-thumb detail-thumb-svg ${showingSvg ? "active" : ""}" data-detail-media="svg" aria-label="切換至地形標高資訊卡">
                    <span>🗺️ 地形卡</span>
                  </button>`
                : ""
            }
          </div>`
        : "";

    const cloudNotes = state.userNotes[c.id] || [];
    const notesHtml = cloudNotes.length
      ? cloudNotes
          .map(
            (n) => `
          <div class="note-item ${n.type === "con" ? "con" : "pro"}">
            <div><strong>${n.type === "con" ? "－" : "＋"} ${esc(n.author)}</strong>：${esc(n.text)}</div>
            ${state.noteTokens[n.id] ? `<button class="note-del-btn" data-del-note="${esc(c.id)}|${esc(n.id)}">×</button>` : ""}
          </div>`
          )
          .join("")
      : '<p style="margin:0;font-size:0.82rem;color:var(--ink-muted);">目前尚無訪客留言，歡迎寫下實際露營心得！</p>';

    $("#detail-body").innerHTML = `
      <div class="detail-hero-grid">
        <div>
          <div class="detail-photo-frame ${showingSvg ? "is-svg" : ""}" data-open-lightbox="${esc(c.id)}|${showingSvg ? realPhotos.length : safeIdx}">
            <img src="${esc(imgSrc)}" alt="${esc(c.name)}" />
          </div>
          ${thumbStripHtml}
          <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-xs ${!showingSvg ? "btn-primary" : ""}" data-detail-media="photo" ${realPhotos.length ? "" : "disabled"}>營區實景照（${realPhotos.length} 張）</button>
            <button type="button" class="btn btn-xs ${showingSvg ? "btn-primary" : ""}" data-detail-media="svg">地形標高資訊卡</button>
            <a class="btn btn-xs" style="margin-left:auto;" href="${esc(c.map_url)}" target="_blank" rel="noopener noreferrer">📍 Google 地圖導航 ↗</a>
          </div>
        </div>

        <div class="detail-booking-box" id="detail-booking-anchor">
          <div style="font-size:0.92rem;font-weight:700;color:var(--pine);">📅 訂位方式與連結</div>
          ${renderAvailCardStrip(c)}
          ${renderTimedReleaseStrip(c)}
          <div style="font-size:0.84rem;"><strong>訂位平台：</strong>${esc(c.booking_platform)}</div>
          <div style="font-size:0.83rem;color:var(--ink-secondary);"><strong>預訂管道：</strong>${esc(c.booking_method)}</div>
          <div style="font-size:0.83rem;color:var(--ink-secondary);"><strong>聯絡／代碼：</strong><span class="mono">${esc(c.booking_contact)}</span></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
            <a class="btn btn-sm btn-primary" style="flex:1;" href="${esc((state.avail.active && state.avail.results[c.id]?.deep_link) || bookHref)}" ${isTel ? "" : 'target="_blank" rel="noopener noreferrer"'}>
              ${state.avail.active && state.avail.results[c.id] && (state.avail.results[c.id].status === "private_available" || state.avail.results[c.id].status === "available") ? `前往訂位（${shortDateMD(state.avail.checkin)}）↗` : bookingActionLabel(c)}
            </a>
            <button class="btn btn-sm" type="button" data-copy-text="${esc(c.booking_contact)}">複製聯絡／代碼</button>
          </div>
          <div style="font-size:0.8rem;line-height:1.55;background:#fff;border:1px solid #d4e3d9;border-radius:8px;padding:9px 11px;">
            <strong>📝 營區訂位介紹：</strong><br>${nl2br(c.booking_guide || "請直接點擊上方連結查看最新空位與訂位辦法。")}
          </div>
        </div>
      </div>

      <div class="detail-section">
        <h3>🌲 營地特色與環境細節</h3>
        <div class="card-tags" style="margin-bottom:10px;">
          ${(c.feature_tags || []).map(renderFeatureTag).join("")}
        </div>
        <p style="margin:0 0 12px;font-size:0.88rem;color:var(--ink);">${esc(c.feature_summary)}</p>
        <div class="detail-kv-grid">
          <div class="detail-kv"><div class="detail-kv-label">林相與景觀特色</div><div class="detail-kv-val">${esc(c.tree_landscape)}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">地形與分區規劃</div><div class="detail-kv-val">${esc(c.terrain_layout)}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">優質包區／推薦區域</div><div class="detail-kv-val">${nl2br(c.recommended_zones || "—")}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">地面鋪面與停車動線</div><div class="detail-kv-val">${esc(c.ground_surface)}｜${esc(c.parking_mode)}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">價位明細</div><div class="detail-kv-val">${esc(c.price_detail)}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">夜衝規定與費用</div><div class="detail-kv-val">${esc(c.night_camp_price || "依營區公告")}</div></div>
        </div>
      </div>

      <div class="detail-section" id="detail-rules-anchor">
        <h3>📋 營區公告守則與須知</h3>
        <div class="detail-kv-grid" style="margin-bottom:12px;">
          <div class="detail-kv"><div class="detail-kv-label">⏰ 進場／退場時間</div><div class="detail-kv-val">${esc(c.checkin_checkout || "依訂位通知")}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">🔇 音量管制時段</div><div class="detail-kv-val">${esc(c.quiet_hours || "22:00 管制")}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">🐾 寵物規範</div><div class="detail-kv-val">${esc(c.pet_policy || "依營區規範")}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">🚿 衛浴與營區設施</div><div class="detail-kv-val">${esc(c.facilities || "—")}</div></div>
        </div>
        <div class="rules-box">
          ${nl2br(c.camp_rules || "請遵循各營區現場及訂位頁面公告之最新守則。")}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
          ${c.rules_url ? `<a class="btn btn-xs btn-soft" href="${esc(c.rules_url)}" target="_blank" rel="noopener noreferrer">開啟官方守則／介紹原頁 ↗</a>` : ""}
          ${c.intro_url && c.intro_url !== c.rules_url ? `<a class="btn btn-xs" href="${esc(c.intro_url)}" target="_blank" rel="noopener noreferrer">參考介紹／實拍連結 ↗</a>` : ""}
        </div>
      </div>

      <div class="detail-section">
        <h3>🚗 路況、大帳提醒與備註</h3>
        <div class="detail-kv-grid">
          <div class="detail-kv"><div class="detail-kv-label">地址／部落位置</div><div class="detail-kv-val">${esc(c.address)}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">路況與車程提醒</div><div class="detail-kv-val">${esc(c.road_access)}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">大帳／營位尺寸提醒</div><div class="detail-kv-val">${esc(c.large_tent_note || "—")}</div></div>
          <div class="detail-kv"><div class="detail-kv-label">查證補充備註</div><div class="detail-kv-val">${esc(c.notes || "—")}</div></div>
        </div>
      </div>

      <div class="detail-section">
        <h3>💬 雲端優缺點與實露筆記（免登入即時同步）</h3>
        <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
          ${c.user_pros ? `<div class="note-item pro"><div><strong>＋ 清單亮點</strong>：${esc(c.user_pros)}</div></div>` : ""}
          ${c.user_cons ? `<div class="note-item con"><div><strong>－ 注意事項</strong>：${esc(c.user_cons)}</div></div>` : ""}
          ${notesHtml}
        </div>
        <form class="note-form" data-note-form="${esc(c.id)}">
          <div class="note-form-row">
            <select name="type" class="sort-select" style="padding:5px 8px;font-size:0.78rem;">
              <option value="pro">＋ 推薦優點</option>
              <option value="con">－ 缺點／提醒</option>
            </select>
            <input type="text" name="author" placeholder="你的暱稱" maxlength="24" value="${esc(state.nickname)}" required />
            <input type="text" name="text" style="flex:2 1 220px;" placeholder="輸入實際露營感想、路況或營主互動經驗..." maxlength="240" required />
            <button type="submit" class="btn btn-xs btn-primary">送出雲端筆記</button>
          </div>
        </form>
      </div>
    `;

    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";

    if (focusSection === "rules") {
      requestAnimationFrame(() => {
        const anchor = $("#detail-rules-anchor");
        if (anchor) anchor.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    } else {
      $("#detail-body").scrollTop = 0;
    }
  }

  function closeDetail() {
    state.detailId = null;
    const modal = $("#detail-modal");
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  }

  // ---------- Lightbox ----------
  function openLightbox(campId, startIdx = null) {
    const c = getCamp(campId);
    if (!c) return;
    const items = getImagesForCamp(c);
    if (!items.length) return;
    let idx = 0;
    if (typeof startIdx === "number" && Number.isFinite(startIdx)) {
      idx = Math.max(0, Math.min(items.length - 1, startIdx));
    } else {
      const m = getCardMediaInfo(c);
      idx = m.mode === "svg" ? items.length - 1 : Math.min(items.length - 1, m.idx || 0);
    }
    state.lightbox = { items, idx };
    renderLightbox();
    $("#lightbox").classList.add("open");
    $("#lightbox").setAttribute("aria-hidden", "false");
  }

  function renderLightbox() {
    const { items, idx } = state.lightbox;
    const cur = items[idx];
    if (!cur) return;
    $("#lightbox-img").src = cur.src;
    $("#lightbox-img").alt = cur.label;
    $("#lightbox-caption").textContent = `${cur.label}（${idx + 1}/${items.length}）`;
  }

  function closeLightbox() {
    $("#lightbox").classList.remove("open");
    $("#lightbox").setAttribute("aria-hidden", "true");
  }

  // ---------- Exports (CSV with UTF-8 BOM, Markdown, JSON) ----------
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  }

  function exportCsv() {
    const cols = ["縣市地區", "營地名稱", "海拔(m)", "評級", "特色標籤", "搶位熱度", "價位", "夜衝", "優質包區", "地面鋪面", "停車方式", "訂位平台", "訂位方式", "訂位連結", "進退場時間", "營區公告守則"];
    const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [cols.map(escCsv).join(",")];
    for (const c of sortCamps(state.camps, state.matrixSortBy)) {
      rows.push(
        [
          c.region_label,
          c.name,
          c.elevation_m,
          c.rating || "",
          (c.feature_tags || []).join("、"),
          c.booking_difficulty,
          c.price_short,
          c.night_camp_price,
          c.recommended_zones,
          c.ground_surface,
          c.parking_mode,
          c.booking_platform,
          c.booking_method,
          c.booking_url,
          c.checkin_checkout,
          c.camp_rules,
        ]
          .map(escCsv)
          .join(",")
      );
    }
    downloadFile("台灣營地候選清單.csv", "\uFEFF" + rows.join("\n"), "text/csv;charset=utf-8");
    showToast("已匯出 CSV（含 UTF-8 BOM，Excel 開啟不亂碼）");
  }

  function buildMarkdownCompare(list) {
    const header = `| 項目 | ${list.map((c) => c.name).join(" | ")} |`;
    const sep = `| --- | ${list.map(() => "---").join(" | ")} |`;
    const mk = (label, fn) => `| ${label} | ${list.map((c) => String(fn(c) || "—").replace(/\n/g, " / ").replace(/\|/g, "／")).join(" | ")} |`;
    return [
      header,
      sep,
      mk("縣市地區與海拔", (c) => `${c.region_label}（${c.elevation_m || "—"}m）`),
      mk("營地特色標籤", (c) => (c.feature_tags || []).join("、")),
      mk("搶位熱度", (c) => c.booking_difficulty),
      mk("價位與夜衝", (c) => `${c.price_short}；${c.night_camp_price}`),
      mk("優質包區", (c) => c.recommended_zones),
      mk("地面與停車", (c) => `${c.ground_surface}／${c.parking_mode}`),
      mk("訂位方式與連結", (c) => `${c.booking_platform}：${c.booking_url || c.booking_contact}`),
      mk("訂位介紹", (c) => c.booking_guide),
      mk("進退場時間", (c) => c.checkin_checkout),
      mk("公告守則", (c) => c.camp_rules),
    ].join("\n");
  }

  function exportAllMarkdown() {
    const list = sortCamps(state.camps, state.matrixSortBy);
    const lines = [
      "| 縣市地區 | 營地名稱 | 海拔 | 營地特色 | 價位 | 搶位熱度 | 訂位方式與連結 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...list.map(
        (c) =>
          `| ${c.region_label} | ${c.name} | ${c.elevation_m || "—"}m | ${(c.feature_tags || []).join("、")} | ${c.price_short} | ${c.booking_difficulty} | [${c.booking_platform}](${c.booking_url || c.intro_url}) |`
      ),
    ];
    downloadFile("台灣營地候選清單.md", lines.join("\n"), "text/markdown;charset=utf-8");
    showToast("已匯出 Markdown 總表");
  }

  // ---------- View Switching ----------
  function switchView(view) {
    state.activeView = view;
    $$(".nav-tab").forEach((b) => {
      const on = b.dataset.view === view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $$(".view-panel").forEach((p) => p.classList.toggle("active", p.id === `view-${view}`));
    if (view === "compare") renderCompare();
    if (view === "matrix") renderMatrix();
  }

  function toggleCompare(campId) {
    const idx = state.compareIds.indexOf(campId);
    if (idx >= 0) {
      state.compareIds.splice(idx, 1);
      showToast("已移出比較清單");
    } else {
      if (state.compareIds.length >= 4) {
        showToast("最多同時並列比較 4 個營地，請先移除 1 個");
        return;
      }
      state.compareIds.push(campId);
      showToast(`已加入比較（目前 ${state.compareIds.length}/4）`);
    }
    saveCompareIds();
    updateCompareBadge();
    renderCatalog();
    if (state.detailId === campId) openDetail(campId);
  }

  function resetAllFilters() {
    state.search = "";
    state.county = "全部";
    state.platform = "全部";
    state.selectedTags.clear();
    state.toggles.ratedOnly = false;
    state.toggles.easyBook = false;
    $("#search-input").value = "";
    $("#platform-select").value = "全部";
    $$("#quick-toggles [data-toggle]").forEach((b) => {
      if (b.dataset.toggle !== "globalSvg") b.classList.remove("toggle-active");
    });
    renderCountyPills();
    renderFeatureTagPills();
    renderCatalog();
  }

  // ---------- Events ----------
  function bindEvents() {
    $$(".nav-tab").forEach((btn) => btn.addEventListener("click", () => switchView(btn.dataset.view)));
    $("#header-go-compare").addEventListener("click", () => switchView("compare"));

    $("#search-input").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderCatalog();
    });
    $("#platform-select").addEventListener("change", (e) => {
      state.platform = e.target.value;
      renderCatalog();
    });
    $("#sort-select").addEventListener("change", (e) => {
      state.sortBy = e.target.value;
      renderCatalog();
    });
    $("#matrix-sort-select").addEventListener("change", (e) => {
      state.matrixSortBy = e.target.value;
      renderMatrix();
    });

    $("#county-pills").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-county]");
      if (!btn) return;
      state.county = btn.dataset.county;
      renderCountyPills();
      renderCatalog();
    });

    $("#feature-tag-pills").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ftag]");
      if (!btn) return;
      const tag = btn.dataset.ftag;
      if (state.selectedTags.has(tag)) state.selectedTags.delete(tag);
      else state.selectedTags.add(tag);
      renderFeatureTagPills();
      renderCatalog();
    });

    $("#quick-toggles").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-toggle]");
      if (!btn) return;
      const k = btn.dataset.toggle;
      state.toggles[k] = !state.toggles[k];
      btn.classList.toggle("toggle-active", state.toggles[k]);
      renderCatalog();
    });

    $("#reset-filters-btn").addEventListener("click", resetAllFilters);

    // Delegate clicks across document
    document.addEventListener("click", (e) => {
      if (e.target.closest("#empty-reset-btn")) {
        resetAllFilters();
        return;
      }
      const stepBtn = e.target.closest("[data-photo-step]");
      if (stepBtn) {
        const [cid, deltaStr] = stepBtn.dataset.photoStep.split("|");
        const camp = getCamp(cid);
        const total = camp ? getRealPhotos(camp).length : 0;
        if (total > 1) {
          const cur = Number(state.cardPhotoIdx[cid] || 0);
          state.cardPhotoIdx[cid] = (cur + Number(deltaStr) + total) % total;
          state.cardMediaMode[cid] = "photo";
          renderCatalog();
        }
        return;
      }
      const mediaBtn = e.target.closest("[data-media-switch]");
      if (mediaBtn) {
        const [cid, mode] = mediaBtn.dataset.mediaSwitch.split("|");
        state.toggles.globalSvg = false;
        const gBtn = document.querySelector('[data-toggle="globalSvg"]');
        if (gBtn) gBtn.classList.remove("toggle-active");
        state.cardMediaMode[cid] = mode;
        renderCatalog();
        return;
      }
      if (e.target.closest(".media-toggle")) return;
      const lbEl = e.target.closest("[data-open-lightbox]");
      if (lbEl) {
        const [cid, idxStr] = lbEl.dataset.openLightbox.split("|");
        trackCampClick(cid);
        openLightbox(cid, idxStr !== undefined ? Number(idxStr) : null);
        return;
      }
      const detEl = e.target.closest("[data-open-detail]");
      if (detEl) {
        const [cid, section] = detEl.dataset.openDetail.split("|");
        trackCampClick(cid);
        state.detailMedia = "photo";
        state.detailPhotoIdx = Number(state.cardPhotoIdx[cid] || 0);
        openDetail(cid, section || "top");
        return;
      }
      const cmpEl = e.target.closest("[data-toggle-compare]");
      if (cmpEl) {
        trackCampClick(cmpEl.dataset.toggleCompare);
        toggleCompare(cmpEl.dataset.toggleCompare);
        return;
      }
      const notesBtn = e.target.closest("[data-toggle-notes]");
      if (notesBtn) {
        const cid = notesBtn.dataset.toggleNotes;
        trackCampClick(cid);
        state.openNotesCards[cid] = !state.openNotesCards[cid];
        renderCatalog();
        return;
      }
      const cardLink = e.target.closest(".camp-card[data-id] a[href]");
      if (cardLink) {
        const cardEl = cardLink.closest(".camp-card[data-id]");
        if (cardEl) trackCampClick(cardEl.dataset.id);
      }
      const ntBtn = e.target.closest("[data-note-type]");
      if (ntBtn) {
        const [cid, t] = ntBtn.dataset.noteType.split("|");
        state.noteDraftType[cid] = t;
        renderCatalog();
        return;
      }
      const delBtn = e.target.closest("[data-del-note]");
      if (delBtn) {
        const [cid, nid] = delBtn.dataset.delNote.split("|");
        deleteCloudNote(cid, nid);
        return;
      }
      const detPhoto = e.target.closest("[data-detail-photo]");
      if (detPhoto && state.detailId) {
        state.detailMedia = "photo";
        state.detailPhotoIdx = Number(detPhoto.dataset.detailPhoto || 0);
        openDetail(state.detailId, "top");
        return;
      }
      const detMed = e.target.closest("[data-detail-media]");
      if (detMed && state.detailId) {
        state.detailMedia = detMed.dataset.detailMedia;
        openDetail(state.detailId, "top");
        return;
      }
      const copyBtn = e.target.closest("[data-copy-text]");
      if (copyBtn) {
        navigator.clipboard?.writeText(copyBtn.dataset.copyText || "").then(() => showToast("已複製聯絡資訊！"));
        return;
      }
      const copyInqBtn = e.target.closest("[data-copy-inquiry]");
      if (copyInqBtn) {
        const camp = getCamp(copyInqBtn.dataset.copyInquiry);
        if (camp) {
          const msg = buildInquiryMessage(camp);
          navigator.clipboard?.writeText(msg).then(() => showToast("已複製問空位訊息！可直接貼給營主"));
        }
        return;
      }
      const quickDateBtn = e.target.closest("[data-quick-date]");
      if (quickDateBtn) {
        const dateEl = $("#avail-date");
        if (dateEl) dateEl.value = quickDateBtn.dataset.quickDate;
        runAvailabilitySearch();
        return;
      }
      const availFilterBtn = e.target.closest("[data-avail-filter]");
      if (availFilterBtn) {
        state.avail.filter = availFilterBtn.dataset.availFilter;
        renderAvailSummaryBar();
        renderCatalog();
        return;
      }
      const presetBtn = e.target.closest(".preset-btn");
      if (presetBtn) {
        state.compareIds = presetBtn.dataset.preset.split(",").filter((id) => getCamp(id)).slice(0, 4);
        saveCompareIds();
        renderCompare();
        showToast(`已套用「${presetBtn.textContent.trim()}」`);
        return;
      }
      const remSlot = e.target.closest("[data-remove-slot]");
      if (remSlot) {
        state.compareIds.splice(Number(remSlot.dataset.removeSlot), 1);
        saveCompareIds();
        renderCompare();
        return;
      }
    });

    // Note form submit
    document.addEventListener("submit", (e) => {
      const form = e.target.closest("[data-note-form]");
      if (!form) return;
      e.preventDefault();
      const cid = form.dataset.noteForm;
      const typeSel = form.querySelector('select[name="type"]');
      const type = typeSel ? typeSel.value : state.noteDraftType[cid] || "pro";
      const author = form.querySelector('input[name="author"]')?.value || "";
      const text = form.querySelector('input[name="text"]')?.value || "";
      submitCloudNote(cid, type, author, text);
    });

    // Compare controls
    $("#compare-slots").addEventListener("change", (e) => {
      const sel = e.target.closest("select[data-slot-idx]");
      if (!sel) return;
      state.compareIds[Number(sel.dataset.slotIdx)] = sel.value;
      saveCompareIds();
      renderCompare();
    });
    $("#diff-only-toggle").addEventListener("change", (e) => {
      state.diffOnly = e.target.checked;
      renderCompare();
    });
    $("#add-slot-btn").addEventListener("click", () => {
      if (state.compareIds.length >= 4) return;
      const next = state.camps.find((c) => !state.compareIds.includes(c.id));
      if (next) {
        state.compareIds.push(next.id);
        saveCompareIds();
        renderCompare();
      }
    });
    $("#copy-md-btn").addEventListener("click", () => {
      const list = state.compareIds.map(getCamp).filter(Boolean);
      const md = buildMarkdownCompare(list);
      navigator.clipboard?.writeText(md).then(() => showToast("已複製 Markdown 比較表！"));
    });

    // Exports
    $("#export-csv-btn").addEventListener("click", exportCsv);
    $("#export-md-btn").addEventListener("click", exportAllMarkdown);
    $("#export-json-btn").addEventListener("click", () => {
      downloadFile("台灣營地候選清單.json", JSON.stringify({ meta: state.meta, camps: state.camps }, null, 2), "application/json");
      showToast("已匯出完整 JSON");
    });

    // Modal & Lightbox controls
    $("#detail-close").addEventListener("click", closeDetail);
    $("#detail-modal").addEventListener("click", (e) => {
      if (e.target === $("#detail-modal")) closeDetail();
    });
    $("#detail-compare-btn").addEventListener("click", () => {
      if (state.detailId) toggleCompare(state.detailId);
    });

    $("#lightbox-close").addEventListener("click", closeLightbox);
    $("#lightbox").addEventListener("click", (e) => {
      if (e.target === $("#lightbox")) closeLightbox();
    });
    $("#lightbox-prev").addEventListener("click", () => {
      const n = state.lightbox.items.length;
      if (!n) return;
      state.lightbox.idx = (state.lightbox.idx - 1 + n) % n;
      renderLightbox();
    });
    $("#lightbox-next").addEventListener("click", () => {
      const n = state.lightbox.items.length;
      if (!n) return;
      state.lightbox.idx = (state.lightbox.idx + 1) % n;
      renderLightbox();
    });

    // Live availability form controls
    $("#avail-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      runAvailabilitySearch();
    });
    $("#avail-clear-btn")?.addEventListener("click", clearAvailabilitySearch);
    $("#avail-private-first")?.addEventListener("change", (e) => {
      state.avail.privateFirst = Boolean(e.target.checked);
      if (state.avail.active) {
        renderAvailSummaryBar();
        renderCatalog();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeLightbox();
        closeDetail();
      }
    });
  }

  // ---------- Init ----------
  function init() {
    const data = window.CAMP_DATA || { meta: {}, camps: [] };
    state.meta = data.meta || {};
    state.camps = Array.isArray(data.camps) ? data.camps : [];

    try {
      const savedCmp = JSON.parse(localStorage.getItem(STORAGE_COMPARE) || "[]");
      if (Array.isArray(savedCmp) && savedCmp.length) state.compareIds = savedCmp.slice(0, 4);
    } catch (_) {}

    loadLocalNotes();

    const realPhotos = state.camps.filter((c) => c.images?.has_real_photo).length;
    $("#header-meta").textContent = `共 ${state.camps.length} 個候選營地（${realPhotos} 筆實景照・已驗證訂位連結與營區守則）｜更新：${state.meta.updated_at || "2026-12"}`;
    $("#count-catalog").textContent = String(state.camps.length);

    const dateEl = $("#avail-date");
    if (dateEl && !dateEl.value) {
      dateEl.value = getUpcomingSaturdayIso(1);
    }
    renderQuickWeekendButtons();

    renderCountyPills();
    renderFeatureTagPills();
    updateCompareBadge();
    renderCatalog();
    bindEvents();

    fetchPendingCount();
    fetchCloudNotes();
    fetchClickCounts();
  }

  init();
})();
