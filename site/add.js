(() => {
  "use strict";

  const API_BASE = "https://camp-compare-api.stewen65.workers.dev";
  const STORAGE_NICKNAME = "camp_user_nickname_v1";

  const CAMP_PLATFORMS = [
    { name: "愛露營 iCamping", url: "https://www.icamping.tw/" },
    { name: "露營樂 EasyCamp", url: "https://www.easycamp.com.tw/" },
    { name: "開心露營 Happycamper", url: "https://www.happycamper.tw/" },
    { name: "露營趣 CampTrip", url: "https://www.camptrip.com.tw/" },
    { name: "Google 地圖找營地", url: "https://www.google.com/maps/search/%E9%9C%B2%E7%87%9F%E5%8D%80/" },
  ];

  const FEATURE_TAG_OPTIONS = [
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
  ];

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

  const $ = (s) => document.querySelector(s);

  const state = {
    camps: [],
    verified: null,
    selectedFeatures: new Set(),
    submitting: false,
  };

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showAlert(el, type, html) {
    el.className = `alert-box show alert-${type}`;
    el.innerHTML = html;
  }

  function clearAlert(el) {
    el.className = "alert-box";
    el.innerHTML = "";
  }

  function normalizeForCompare(urlStr) {
    try {
      const u = new URL(urlStr);
      return (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search).toLowerCase();
    } catch {
      return String(urlStr || "").trim().toLowerCase();
    }
  }

  function detectPlatform(host) {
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

  function validateUrlClient(raw) {
    if (!raw || !raw.trim()) {
      return { ok: false, error: "請先貼上營地的訂位頁（愛露營／露營樂／官網）、官方粉專或 Google 地圖網址。" };
    }
    let u;
    try {
      u = new URL(raw.trim());
    } catch {
      return { ok: false, error: "網址格式不正確，請複製瀏覽器網址列的完整 https:// 網址。" };
    }
    if (!["http:", "https:"].includes(u.protocol)) {
      return { ok: false, error: "網址必須以 https:// 或 http:// 開頭。" };
    }
    const tracking = ["srsltid", "fbclid", "gclid", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "spm", "mibextid"];
    tracking.forEach((k) => u.searchParams.delete(k));
    if (u.protocol === "http:" && !u.hostname.endsWith("blogspot.com") && !u.hostname.includes("lilenci.com.tw")) {
      u.protocol = "https:";
    }

    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "localhost" || !host.includes(".") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      return { ok: false, error: "請輸入公開的營地網址（不支援本機或純 IP 網址）。" };
    }
    for (const b of BLOCKED_DOMAINS) {
      if (host === b.match || host.endsWith("." + b.match)) {
        return { ok: false, error: `無法接受此網域（${host}）：${b.reason}` };
      }
    }
    const pathClean = u.pathname.replace(/\/+$/, "").toLowerCase();
    if (PLATFORM_HOSTS.has(host) && BARE_PATHS.has(pathClean) && !u.search) {
      return {
        ok: false,
        error: `這是平台首頁或搜尋頁（${u.href}），無法判定要新增哪個營地。請點進該營地的「專屬介紹頁或訂位頁」再複製網址。`,
      };
    }
    return { ok: true, cleanUrl: u.href, host, platform: detectPlatform(host) };
  }

  function cleanCampTitleHint(rawTitle) {
    if (!rawTitle) return "";
    let s = String(rawTitle).trim();
    s = s
      .replace(/\s*[-|｜–—]\s*(?:愛露營|露營樂|露營趣|Facebook|Instagram|Google 地圖|Google Maps|官方網站|首頁).*$/i, "")
      .replace(/^(?:愛露營|露營樂|露營趣)\s*[-|｜:：]\s*/i, "")
      .trim();
    return s.slice(0, 80);
  }

  function findDuplicateCamp(cleanUrl, titleHint) {
    const norm = normalizeForCompare(cleanUrl);
    const titleLower = String(titleHint || "").toLowerCase();
    return (
      state.camps.find((c) => {
        const urls = [c.booking_url, c.intro_url, c.rules_url].filter(Boolean);
        if (urls.some((u) => normalizeForCompare(u) === norm)) return true;
        if (titleLower.length >= 2 && c.name && titleLower.includes(c.name.toLowerCase())) {
          return true;
        }
        return false;
      }) || null
    );
  }

  function setStepLocks() {
    const s2 = $("#step-2");
    const s3 = $("#step-3");
    const cb = $("#confirm-official-cb");
    const submitBtn = $("#submit-request-btn");
    const copyBtn = $("#copy-request-btn");

    const hasVerified = !!state.verified;
    s2.classList.toggle("is-locked", !hasVerified);
    cb.disabled = !hasVerified;

    const confirmed = hasVerified && cb.checked;
    s3.classList.toggle("is-locked", !confirmed);

    const nick = ($("#submitter-input").value || "").trim();
    const ready = confirmed && nick.length > 0 && !state.submitting;
    submitBtn.disabled = !ready;
    copyBtn.disabled = !confirmed;
  }

  function renderPlatformDirectory() {
    const wrap = $("#platform-directory");
    if (!wrap) return;
    wrap.innerHTML = CAMP_PLATFORMS.map(
      (p) =>
        `<a class="brand-chip" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)} ↗</a>`
    ).join("");
  }

  function renderFeatureChips() {
    const wrap = $("#feature-quick-chips");
    if (!wrap) return;
    wrap.innerHTML = FEATURE_TAG_OPTIONS.map((tag) => {
      const active = state.selectedFeatures.has(tag) ? "active" : "";
      return `<button type="button" class="pill ${active}" data-ftag="${esc(tag)}">${esc(tag)}</button>`;
    }).join("");
  }

  async function handleVerify() {
    const input = $("#official-url-input");
    const alertEl = $("#url-alert");
    const dupEl = $("#dup-alert");
    const previewWrap = $("#preview-wrap");
    const verifyBtn = $("#verify-url-btn");
    const cb = $("#confirm-official-cb");

    clearAlert(alertEl);
    clearAlert(dupEl);
    cb.checked = false;
    state.verified = null;
    setStepLocks();

    const check = validateUrlClient(input.value);
    if (!check.ok) {
      showAlert(alertEl, "err", esc(check.error));
      previewWrap.innerHTML = `<p style="margin:0;font-size:0.86rem;color:var(--ink-muted);">請先修正步驟 1 的網址後再驗證。</p>`;
      return;
    }

    verifyBtn.disabled = true;
    verifyBtn.textContent = "驗證中...";
    previewWrap.innerHTML = `<p style="margin:0;font-size:0.86rem;color:var(--ink-secondary);">正在向雲端伺服器連線驗證頁面標題與縮圖...</p>`;

    let data = null;
    try {
      const resp = await fetch(`${API_BASE}/api/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: check.cleanUrl }),
      });
      data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) {
        showAlert(alertEl, "err", esc(data?.error || `伺服器驗證未通過（HTTP ${resp.status}）。`));
        previewWrap.innerHTML = `<p style="margin:0;font-size:0.86rem;color:var(--ink-muted);">請貼上正確的營地訂位頁或官方連結。</p>`;
        verifyBtn.disabled = false;
        verifyBtn.textContent = "驗證營地頁面";
        return;
      }
    } catch (err) {
      showAlert(alertEl, "err", "暫時無法連線至雲端驗證服務，請稍後再試。");
      previewWrap.innerHTML = `<p style="margin:0;font-size:0.86rem;color:var(--ink-muted);">網路連線異常。</p>`;
      verifyBtn.disabled = false;
      verifyBtn.textContent = "驗證營地頁面";
      return;
    }

    verifyBtn.disabled = false;
    verifyBtn.textContent = "重新驗證";

    const verified = {
      canonicalUrl: data.canonicalUrl || check.cleanUrl,
      host: data.host || check.host,
      platform: data.platform || check.platform,
      title: data.title || "",
      description: data.description || "",
      image: data.image || "",
      previewOk: !!data.previewOk,
    };
    state.verified = verified;

    // Pre-fill camp name hint if empty and title detected
    const nameInput = $("#camp-name-input");
    const guessedName = cleanCampTitleHint(verified.title);
    if (guessedName && !nameInput.value.trim()) {
      nameInput.value = guessedName;
    }

    showAlert(
      alertEl,
      "ok",
      `✓ 網址驗證通過！已辨識來源平台：<strong>${esc(verified.platform)}</strong>（<code>${esc(verified.host)}</code>）`
    );

    const imgHtml = verified.image
      ? `<img src="${esc(verified.image)}" alt="${esc(verified.title || verified.host)}" onerror="this.style.display='none'" />`
      : "";
    const titleText = verified.title
      ? esc(verified.title)
      : `（此平台未公開 HTML 預覽標題，請在步驟 3 填寫「營地名稱」協助收錄）`;
    const descHtml = verified.description
      ? `<p style="margin:4px 0 0;font-size:0.8rem;color:var(--ink-secondary);">${esc(verified.description.slice(0, 160))}</p>`
      : "";

    previewWrap.innerHTML = `
      <div class="preview-card">
        ${imgHtml}
        <div style="flex:1;min-width:220px;">
          <div style="font-size:0.76rem;color:var(--pine);font-weight:700;margin-bottom:3px;">
            ${esc(verified.platform)} · ${esc(verified.host)}
          </div>
          <div style="font-weight:700;font-size:0.95rem;color:var(--ink);">${titleText}</div>
          ${descHtml}
          <div style="margin-top:6px;font-size:0.78rem;word-break:break-all;">
            <a href="${esc(verified.canonicalUrl)}" target="_blank" rel="noopener">${esc(verified.canonicalUrl)} ↗</a>
          </div>
        </div>
      </div>
    `;

    const dup = findDuplicateCamp(verified.canonicalUrl, guessedName);
    if (dup) {
      showAlert(
        dupEl,
        "warn",
        `⚠️ 清單中似乎已收錄相近營地：<strong>${esc(dup.name)}</strong>（${esc(dup.region_label || dup.county || "")}，${esc(dup.booking_platform || "")}）。若這是不同營區或想補新訂位頁，仍可繼續勾選送出。`
      );
    }

    setStepLocks();
    $("#step-2").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function buildShareCardText() {
    const v = state.verified;
    if (!v) return "";
    const name = ($("#camp-name-input").value || "").trim() || cleanCampTitleHint(v.title) || v.host;
    const region = ($("#region-input").value || "").trim() || "待補";
    const features = Array.from(state.selectedFeatures).join("、") || "待自動補齊";
    const bookingNote = ($("#booking-note-input").value || "").trim();
    const pros = ($("#pros-input").value || "").trim();
    const cons = ($("#cons-input").value || "").trim();
    const submitter = ($("#submitter-input").value || "").trim() || "露友";
    return [
      `【新增營地候選申請】${name}`,
      `- 地區：${region}`,
      `- 來源平台：${v.platform}`,
      `- 連結：${v.canonicalUrl}`,
      `- 特色標籤：${features}`,
      bookingNote ? `- 訂位提醒：${bookingNote}` : null,
      pros ? `- 推薦亮點：${pros}` : null,
      cons ? `- 注意事項：${cons}` : null,
      `- 推薦人：${submitter}`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  async function handleSubmit() {
    if (!state.verified || state.submitting) return;
    const fb = $("#submit-feedback");
    const banner = $("#submit-result-banner");
    clearAlert(fb);
    clearAlert(banner);

    const submitter = ($("#submitter-input").value || "").trim();
    if (!submitter) {
      showAlert(fb, "err", "請填寫推薦人暱稱。");
      return;
    }
    try {
      localStorage.setItem(STORAGE_NICKNAME, submitter);
    } catch (_) {}

    const payload = {
      confirmed: true,
      official_url: state.verified.canonicalUrl,
      official_title: state.verified.title || "",
      official_image: state.verified.image || "",
      camp_name_hint: ($("#camp-name-input").value || "").trim() || cleanCampTitleHint(state.verified.title) || state.verified.host,
      region_hint: ($("#region-input").value || "").trim(),
      feature_hints: Array.from(state.selectedFeatures),
      booking_note: ($("#booking-note-input").value || "").trim(),
      submitter,
      pros: ($("#pros-input").value || "").trim(),
      cons: ($("#cons-input").value || "").trim(),
    };

    state.submitting = true;
    const btn = $("#submit-request-btn");
    const origText = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "送出中...";

    try {
      const resp = await fetch(`${API_BASE}/api/requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (resp.status === 409) {
        showAlert(fb, "warn", esc(data?.error || "此營地連結已在待收錄清單中，無須重複送出！"));
      } else if (!resp.ok || !data?.ok) {
        showAlert(fb, "err", esc(data?.error || `送出失敗（HTTP ${resp.status}）。`));
      } else {
        showAlert(
          banner,
          "ok",
          `<strong>✓ 已成功加入雲端待收錄清單！</strong><br/>` +
            `營地：<strong>${esc(data.request.camp_name_hint)}</strong>（推薦人：${esc(data.request.submitter)}）。<br/>` +
            `雲端每 5 分鐘自動巡檢到新申請後，會自動補齊營地特色、訂位連結、營區守則與照片並同步更新首頁。`
        );
        // Reset inputs for next submission
        $("#official-url-input").value = "";
        $("#camp-name-input").value = "";
        $("#region-input").value = "";
        $("#booking-note-input").value = "";
        $("#pros-input").value = "";
        $("#cons-input").value = "";
        $("#confirm-official-cb").checked = false;
        state.verified = null;
        state.selectedFeatures.clear();
        renderFeatureChips();
        clearAlert($("#url-alert"));
        clearAlert($("#dup-alert"));
        $("#preview-wrap").innerHTML = `<p style="margin:0;font-size:0.86rem;color:var(--ink-muted);">完成步驟 1 驗證後，這裡會顯示營地頁面標題、所屬平台、縮圖與重複檢查結果。</p>`;
        await loadPendingRequests();
        banner.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    } catch {
      showAlert(fb, "err", "送出時網路異常，請稍後再試。");
    } finally {
      state.submitting = false;
      btn.innerHTML = origText;
      setStepLocks();
    }
  }

  function formatDate(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch {
      return String(iso).slice(0, 16);
    }
  }

  async function loadPendingRequests() {
    const box = $("#pending-requests");
    if (!box) return;
    try {
      const resp = await fetch(`${API_BASE}/api/requests?status=all`, { cache: "no-store" });
      const data = await resp.json();
      const list = Array.isArray(data?.requests) ? data.requests : [];
      if (!list.length) {
        box.innerHTML = `<p style="margin:0;font-size:0.84rem;color:var(--ink-muted);">目前尚無待收錄申請，歡迎在上方貼上你口袋名單裡的優質露營區！</p>`;
        return;
      }
      box.innerHTML = list
        .slice(0, 40)
        .map((r) => {
          const statusLabel =
            r.status === "done"
              ? "已收錄上線"
              : r.status === "rejected"
              ? "未收錄"
              : "待自動收錄";
          const statusCls = r.status === "done" ? "status-done" : "status-pending";
          const ftags = Array.isArray(r.feature_hints) && r.feature_hints.length
            ? `<div class="feature-row" style="margin-top:6px;">${r.feature_hints
                .map((t) => `<span class="ftag ftag-default">${esc(t)}</span>`)
                .join("")}</div>`
            : "";
          return `
            <article class="request-item">
              <div class="request-top">
                <div>
                  <span class="status-pill ${statusCls}">${statusLabel}</span>
                  <strong style="margin-left:6px;font-size:0.93rem;">${esc(r.camp_name_hint || r.official_title || r.host)}</strong>
                  ${r.region_hint ? `<span style="margin-left:6px;font-size:0.78rem;color:var(--ink-secondary);">${esc(r.region_hint)}</span>` : ""}
                </div>
                <span style="font-size:0.75rem;color:var(--ink-muted);">推薦人：${esc(r.submitter || "露友")} · ${esc(formatDate(r.submitted_at))}</span>
              </div>
              <div style="margin-top:6px;font-size:0.79rem;word-break:break-all;">
                <span style="color:var(--pine);font-weight:600;">${esc(r.platform || r.host)}</span> ·
                <a href="${esc(r.official_url)}" target="_blank" rel="noopener">${esc(r.official_url)} ↗</a>
              </div>
              ${ftags}
              ${r.booking_note ? `<div style="margin-top:5px;font-size:0.8rem;color:var(--ink-secondary);"><strong>訂位提醒：</strong>${esc(r.booking_note)}</div>` : ""}
              ${r.pros ? `<div style="margin-top:4px;font-size:0.8rem;color:var(--ok);"><strong>亮點：</strong>${esc(r.pros)}</div>` : ""}
              ${r.cons ? `<div style="margin-top:3px;font-size:0.8rem;color:var(--amber);"><strong>注意：</strong>${esc(r.cons)}</div>` : ""}
              ${r.admin_note ? `<div style="margin-top:4px;font-size:0.78rem;color:var(--ink-muted);">處理備註：${esc(r.admin_note)}</div>` : ""}
            </article>
          `;
        })
        .join("");
    } catch {
      box.innerHTML = `<p style="margin:0;font-size:0.84rem;color:var(--ink-muted);">暫時無法讀取待收錄清單，請按右上角「重新整理」再試。</p>`;
    }
  }

  function bindEvents() {
    $("#verify-url-btn").addEventListener("click", handleVerify);
    $("#official-url-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleVerify();
      }
    });
    $("#confirm-official-cb").addEventListener("change", setStepLocks);
    $("#submitter-input").addEventListener("input", setStepLocks);

    $("#feature-quick-chips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ftag]");
      if (!btn) return;
      const tag = btn.dataset.ftag;
      if (state.selectedFeatures.has(tag)) {
        state.selectedFeatures.delete(tag);
      } else {
        state.selectedFeatures.add(tag);
      }
      renderFeatureChips();
    });

    $("#submit-request-btn").addEventListener("click", handleSubmit);

    $("#copy-request-btn").addEventListener("click", async () => {
      const text = buildShareCardText();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        showAlert($("#submit-feedback"), "ok", "✓ 已複製申請卡文字到剪貼簿！");
      } catch {
        showAlert($("#submit-feedback"), "warn", "無法自動寫入剪貼簿，請手動送出雲端申請即可。");
      }
    });

    $("#refresh-requests-btn").addEventListener("click", loadPendingRequests);
  }

  function init() {
    state.camps = Array.isArray(window.CAMP_DATA?.camps) ? window.CAMP_DATA.camps : [];
    try {
      const savedNick = localStorage.getItem(STORAGE_NICKNAME);
      if (savedNick) $("#submitter-input").value = savedNick;
    } catch (_) {}
    renderPlatformDirectory();
    renderFeatureChips();
    bindEvents();
    setStepLocks();
    loadPendingRequests();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
