(() => {
  if (window.__KIMI_FEED_SHIELD_CONTENT__) return;
  window.__KIMI_FEED_SHIELD_CONTENT__ = true;

  const MSG_SOURCE = "KIMI_FEED_SHIELD_GQL";

  let settings = null;
  let presets = {};
  let levelsioMeta = { count: 0 };

  // Pre-viewport buffer & decision registry keyed by tweet_id
  const tweetStore = new Map();     // tweet_id -> tweet object
  const decisions = new Map();      // tweet_id -> decision object
  const userRevealed = new Set();   // tweet_ids manually unhidden by user
  const pendingQueue = new Set();   // tweet_ids waiting for classification
  const firstSeenAt = new Map();    // tweet_id -> ms timestamp for fail-open veil timeout
  let firstBatchDispatched = false;
  const VEIL_TIMEOUT_MS = 9500;
  let flushTimer = null;
  let isFlushing = false;

  const stats = {
    prefetched: 0,
    kept: 0,
    filtered: 0,
    spamListHits: 0,
    lastLatencyMs: 0,
    lastModel: "kimi-k3.2-flash",
    lastStatus: "Ready"
  };

  // --- HUD Management ---
  let hudEl = null;
  let hudMinimized = false;

  function renderHud() {
    if (!settings || !settings.showHud) {
      if (hudEl) hudEl.remove();
      hudEl = null;
      return;
    }

    if (!hudEl) {
      hudEl = document.createElement("div");
      hudEl.id = "kfs-hud";
      document.body.appendChild(hudEl);
    }

    hudEl.className = hudMinimized ? "kfs-hud-minimized" : "";

    const activeDot = settings.enabled ? "kfs-dot" : "kfs-dot paused";
    const presetButtons = Object.entries(presets)
      .map(
        ([k, v]) =>
          `<button class="kfs-chip ${settings.presetKey === k ? "active" : ""}" data-preset="${k}">${v.label}</button>`
      )
      .join("");

    hudEl.innerHTML = `
      <div class="kfs-hud-header" id="kfs-hud-toggle" title="Click to expand/minimize">
        <div class="kfs-hud-title">
          <span class="${activeDot}"></span>
          <span>Kimi Feed Shield</span>
        </div>
        <span style="color:#7dd3fc;font-weight:600;font-size:11px;">${stats.filtered} hidden</span>
      </div>
      <div class="kfs-hud-body">
        <div class="kfs-stats-grid">
          <div class="kfs-stat-card">
            <div class="kfs-stat-val accent">${stats.filtered}</div>
            <div class="kfs-stat-lbl">Filtered</div>
          </div>
          <div class="kfs-stat-card">
            <div class="kfs-stat-val">${stats.kept}</div>
            <div class="kfs-stat-lbl">Kept</div>
          </div>
          <div class="kfs-stat-card">
            <div class="kfs-stat-val">${stats.prefetched}</div>
            <div class="kfs-stat-lbl">Prefetched</div>
          </div>
        </div>
        <div class="kfs-hud-meta">
          <span>Model: <strong style="color:#e2e8f0">${stats.lastModel}</strong></span>
          <span>${stats.lastLatencyMs ? `${stats.lastLatencyMs}ms` : stats.lastStatus}</span>
        </div>
        <div class="kfs-hud-meta">
          <span>@levelsio list: ${settings.levelsioListEnabled ? `${levelsioMeta.count.toLocaleString()} accts` : "Off"}</span>
          <span>Vision: ${!settings.visionEnabled ? "OFF" : settings.videoEnabled ? "Img+Vid" : "Img"}</span>
        </div>
        <div class="kfs-hud-chips">${presetButtons}</div>
        <div class="kfs-hud-footer">
          <button id="kfs-btn-pause">${settings.enabled ? "Pause" : "Resume"}</button>
          <button id="kfs-btn-mode">${settings.displayMode === "collapse" ? "Collapse" : "Blur"}</button>
          <button id="kfs-btn-handles" class="${settings.hideHandlesInPill ? "kfs-btn-active" : ""}" title="Toggle @handle visibility in pills">${settings.hideHandlesInPill ? "@ Hidden" : "@ Shown"}</button>
          <button id="kfs-btn-reason" class="${settings.hideReasonInPill ? "kfs-btn-active" : ""}" title="Toggle filter reason text in pills">${settings.hideReasonInPill ? "Why: Off" : "Why: On"}</button>
        </div>
      </div>
    `;

    hudEl.querySelector("#kfs-hud-toggle")?.addEventListener("click", () => {
      hudMinimized = !hudMinimized;
      renderHud();
    });

    hudEl.querySelectorAll(".kfs-chip").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const key = btn.getAttribute("data-preset");
        if (!key || !presets[key]) return;
        const resp = await chrome.runtime.sendMessage({
          type: "SAVE_SETTINGS",
          settings: { presetKey: key, filterPrompt: presets[key].prompt }
        });
        if (resp?.settings) {
          settings = resp.settings;
          reEvaluateAll();
        }
      });
    });

    hudEl.querySelector("#kfs-btn-pause")?.addEventListener("click", async () => {
      const resp = await chrome.runtime.sendMessage({
        type: "SAVE_SETTINGS",
        settings: { enabled: !settings.enabled }
      });
      if (resp?.settings) {
        settings = resp.settings;
        applyDecisionsToDom();
        renderHud();
      }
    });

    hudEl.querySelector("#kfs-btn-mode")?.addEventListener("click", async () => {
      const nextMode = settings.displayMode === "collapse" ? "blur" : "collapse";
      const resp = await chrome.runtime.sendMessage({
        type: "SAVE_SETTINGS",
        settings: { displayMode: nextMode }
      });
      if (resp?.settings) {
        settings = resp.settings;
        applyDecisionsToDom();
        renderHud();
      }
    });

    hudEl.querySelector("#kfs-btn-handles")?.addEventListener("click", async () => {
      const resp = await chrome.runtime.sendMessage({
        type: "SAVE_SETTINGS",
        settings: { hideHandlesInPill: !settings.hideHandlesInPill }
      });
      if (resp?.settings) {
        settings = resp.settings;
        applyDecisionsToDom();
        renderHud();
      }
    });

    hudEl.querySelector("#kfs-btn-reason")?.addEventListener("click", async () => {
      const resp = await chrome.runtime.sendMessage({
        type: "SAVE_SETTINGS",
        settings: { hideReasonInPill: !settings.hideReasonInPill }
      });
      if (resp?.settings) {
        settings = resp.settings;
        applyDecisionsToDom();
        renderHud();
      }
    });
  }

  // --- Tweet DOM Helpers (2026 X.com DOM: <article> without data-testid="tweet") ---
  function queryTweetArticles() {
    return document.querySelectorAll('article[data-testid="tweet"], article');
  }

  function getTweetIdFromArticle(article) {
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      const m = href.match(/^\/[^/]+\/status\/(\d+)/) || href.match(/\/status\/(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  function extractTweetFromDom(article, tweetId) {
    const textEl = article.querySelector('[data-testid="tweetText"]');
    const text = (textEl ? textEl.innerText : article.innerText || "").replace(/\s+/g, " ").trim();

    let screenName = "";
    const link = article.querySelector('a[href*="/status/"]');
    const hm = link?.getAttribute("href")?.match(/^\/([^/]+)\/status\/\d+/);
    if (hm) {
      screenName = hm[1];
    } else {
      const handleMatch = (article.innerText || "").match(/@([A-Za-z0-9_]+)/);
      if (handleMatch) screenName = handleMatch[1];
    }

    const mediaUrls = [];
    const mediaEls = article.querySelectorAll(
      '[data-testid="tweetPhoto"] img, img[src*="pbs.twimg.com/media"], img[src*="pbs.twimg.com/ext_tw_video_thumb"], img[src*="pbs.twimg.com/amplify_video_thumb"], video[poster*="pbs.twimg.com"]'
    );
    const seenUrls = new Set();
    for (const el of mediaEls) {
      const src = el.tagName === "VIDEO" ? el.getAttribute("poster") : el.getAttribute("src");
      if (src && src.startsWith("https://pbs.twimg.com/") && !seenUrls.has(src)) {
        seenUrls.add(src);
        mediaUrls.push(src);
      }
    }

    return {
      id: tweetId,
      screenName: screenName.toLowerCase(),
      displayHandle: screenName,
      displayName: "",
      text: text.slice(0, 900),
      quotedText: "",
      mediaUrls: mediaUrls.slice(0, 2),
      mediaTypes: mediaUrls.map(() => "photo"),
      endpoint: "DOM_FALLBACK",
      capturedAt: Date.now()
    };
  }

  function clearArticleOverlay(article) {
    article.classList.remove("kfs-hidden-article", "kfs-blurred-article", "kfs-scanning-veil");
    delete article.dataset.kfsAppliedKey;
    article.parentElement?.classList.remove("kfs-compact-cell");
    const cell = article.closest('[data-testid="cellInnerDiv"]') || article.parentElement;
    if (cell) {
      cell.querySelectorAll(".kfs-collapsed-pill").forEach((el) => el.remove());
    }
    article.querySelectorAll(".kfs-blur-banner").forEach((el) => el.remove());
  }

  function createPillElement(tweetId, dec, tweet) {
    const pill = document.createElement("div");
    pill.className = "kfs-collapsed-pill";
    pill.dataset.kfsTweetId = tweetId;

    const confPct = Math.round((dec.confidence || 0.85) * 100);
    const showHandle = !settings?.hideHandlesInPill && Boolean(tweet?.displayHandle);
    const showReason = !settings?.hideReasonInPill;
    const handle = showHandle ? `@${tweet.displayHandle}` : "";
    const reasonText = showReason ? (dec.reason || "Matched filter rule") : "";
    const detailLine = [handle, reasonText].filter(Boolean).join(" — ");

    pill.innerHTML = `
      <div class="kfs-pill-left">
        <span class="kfs-bolt">⚡</span>
        <span class="kfs-badge">${dec.category || "Filtered"} · ${confPct}%</span>
        ${detailLine ? `<span class="kfs-reason" title="${detailLine.replace(/"/g, "&quot;")}">${detailLine}</span>` : ""}
      </div>
      <div class="kfs-pill-actions">
        <button class="kfs-btn" data-act="show">Show</button>
        ${tweet?.screenName ? `<button class="kfs-btn" data-act="allow" title="Always allow this author">Allow</button>` : ""}
      </div>
    `;

    pill.querySelector('[data-act="show"]')?.addEventListener("click", (e) => {
      e.stopPropagation();
      userRevealed.add(tweetId);
      applyDecisionsToDom();
    });

    pill.querySelector('[data-act="allow"]')?.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!tweet?.screenName) return;
      userRevealed.add(tweetId);
      const resp = await chrome.runtime.sendMessage({
        type: "ALLOW_HANDLE",
        handle: tweet.screenName
      });
      if (resp?.settings) settings = resp.settings;
      decisions.set(tweetId, {
        id: tweetId,
        action: "keep",
        category: "Allowlisted",
        confidence: 1,
        reason: "User allowlisted"
      });
      applyDecisionsToDom();
    });

    return pill;
  }

  function applyDecisionToArticle(article, tweetId) {
    if (!settings || !settings.enabled || userRevealed.has(tweetId)) {
      if (article.dataset.kfsAppliedKey || article.classList.contains("kfs-scanning-veil")) {
        clearArticleOverlay(article);
      }
      return;
    }

    const dec = decisions.get(tweetId);
    if (!dec || dec.action === "keep") {
      if (article.dataset.kfsAppliedKey || article.classList.contains("kfs-scanning-veil")) {
        clearArticleOverlay(article);
      }
      return;
    }

    const mode = settings.displayMode || "collapse";
    const expectedKey = `${tweetId}:${dec.action}:${mode}:${settings.hideHandlesInPill ? 1 : 0}:${settings.hideReasonInPill ? 1 : 0}`;
    if (article.dataset.kfsAppliedKey === expectedKey) {
      return; // Already rendered with exact state; avoid flicker on scroll/mutation ticks
    }

    clearArticleOverlay(article);
    const tweet = tweetStore.get(tweetId);

    if (mode === "blur") {
      article.classList.add("kfs-blurred-article");
      const banner = document.createElement("div");
      banner.className = "kfs-blur-banner";
      banner.appendChild(createPillElement(tweetId, dec, tweet));
      article.appendChild(banner);
    } else {
      article.classList.add("kfs-hidden-article");
      article.parentElement?.classList.add("kfs-compact-cell");
      const cell = article.closest('[data-testid="cellInnerDiv"]') || article.parentElement;
      if (cell) {
        const pill = createPillElement(tweetId, dec, tweet);
        article.insertAdjacentElement("beforebegin", pill);
      }
    }
    article.dataset.kfsAppliedKey = expectedKey;
  }

  let veilSweepTimer = null;
  function scheduleVeilSweep() {
    if (veilSweepTimer) return;
    veilSweepTimer = setTimeout(() => {
      veilSweepTimer = null;
      applyDecisionsToDom();
    }, 800);
  }

  function applyDecisionsToDom() {
    const articles = queryTweetArticles();
    const now = Date.now();
    let anyVeiled = false;

    for (const article of articles) {
      const tid = getTweetIdFromArticle(article);
      if (!tid) continue;
      if (decisions.has(tid)) {
        applyDecisionToArticle(article, tid);
      } else if (
        settings?.enabled &&
        settings?.zeroFlashVeil !== false &&
        !userRevealed.has(tid) &&
        pendingQueue.has(tid)
      ) {
        if (!firstSeenAt.has(tid)) firstSeenAt.set(tid, now);
        if (now - firstSeenAt.get(tid) < VEIL_TIMEOUT_MS) {
          if (!article.classList.contains("kfs-scanning-veil")) {
            clearArticleOverlay(article);
            article.classList.add("kfs-scanning-veil");
            article.dataset.kfsAppliedKey = `${tid}:veil`;
          }
          anyVeiled = true;
        } else {
          // Fail-open after 4.5s so API latency or 429 never hides the user's feed
          clearArticleOverlay(article);
        }
      } else if (article.dataset.kfsAppliedKey || article.classList.contains("kfs-scanning-veil")) {
        clearArticleOverlay(article);
      }
    }

    if (anyVeiled) scheduleVeilSweep();
  }

  function recomputeStats() {
    let kept = 0;
    let filtered = 0;
    let spamListHits = 0;
    for (const dec of decisions.values()) {
      if (dec.action === "keep") kept++;
      else {
        filtered++;
        if (dec.tier === "tier0_levelsio") spamListHits++;
      }
    }
    stats.kept = kept;
    stats.filtered = filtered;
    stats.spamListHits = spamListHits;
  }

  // --- Batch Queue & Classification ---
  function enqueueTweets(tweets) {
    if (!settings || !settings.enabled) return;
    let added = 0;
    for (const t of tweets) {
      if (!t || !t.id) continue;
      if (!tweetStore.has(t.id)) {
        tweetStore.set(t.id, t);
        if (t.endpoint !== "DOM_FALLBACK") stats.prefetched++;
      } else if (t.endpoint !== "DOM_FALLBACK") {
        const prev = tweetStore.get(t.id);
        if (prev.endpoint === "DOM_FALLBACK") stats.prefetched++;
        tweetStore.set(t.id, {
          ...prev,
          ...t,
          mediaUrls: (t.mediaUrls && t.mediaUrls.length) ? t.mediaUrls : prev.mediaUrls,
          videoUrls: (t.videoUrls && t.videoUrls.length) ? t.videoUrls : prev.videoUrls
        });
      }
      if (!decisions.has(t.id) && !pendingQueue.has(t.id)) {
        pendingQueue.add(t.id);
        added++;
      }
    }
    if (added > 0) {
      applyDecisionsToDom(); // Apply Zero-Flash Veil immediately to newly queued visible posts
      scheduleFlush(firstBatchDispatched ? 250 : 0);
    }
  }

  function scheduleFlush(delayMs = 250) {
    if (flushTimer) return;
    if (delayMs === 0) {
      flushQueue();
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushQueue();
    }, delayMs);
  }

  async function flushQueue() {
    if (isFlushing || pendingQueue.size === 0 || !settings?.enabled) return;
    isFlushing = true;

    const isFastFirstBatch = !firstBatchDispatched;
    firstBatchDispatched = true;
    const batchSize = isFastFirstBatch ? 5 : 12;
    const batchIds = [...pendingQueue].slice(0, batchSize);
    const batchTweets = batchIds.map((id) => tweetStore.get(id)).filter(Boolean);

    try {
      stats.lastStatus = isFastFirstBatch
        ? `Fast-scanning ${batchTweets.length}…`
        : `Scanning ${batchTweets.length}…`;
      renderHud();

      const resp = await chrome.runtime.sendMessage({
        type: "CLASSIFY_BATCH",
        tweets: batchTweets,
        fastViewport: isFastFirstBatch
      });

      if (resp?.decisions) {
        for (const d of resp.decisions) {
          decisions.set(d.id, d);
          pendingQueue.delete(d.id);
        }
        if (resp.latencyMs && !resp.rateLimited && !resp.error) {
          stats.lastLatencyMs = resp.latencyMs;
        }
        if (resp.model) stats.lastModel = resp.model;
      }

      if (resp?.rateLimited) {
        const waitMs = Math.max(2000, resp.retryAfterMs || 5000);
        stats.lastStatus = `RPM wait ${Math.ceil(waitMs / 1000)}s`;
        // Immediately fail-open veiled tweets on 429 so user is never blocked during RPM cooldown
        for (const id of batchIds) firstSeenAt.set(id, 0);
        scheduleFlush(waitMs);
      } else if (resp?.error) {
        stats.lastStatus = "API error (check popup)";
        for (const id of batchIds) {
          firstSeenAt.set(id, 0);
          pendingQueue.delete(id);
        }
      } else {
        stats.lastStatus = "Active";
        if (pendingQueue.size > 0) scheduleFlush(600);
      }

      recomputeStats();
      applyDecisionsToDom();
      renderHud();
    } catch (_) {
      stats.lastStatus = "Idle";
    } finally {
      isFlushing = false;
    }
  }

  function reEvaluateAll() {
    decisions.clear();
    userRevealed.clear();
    pendingQueue.clear();
    firstSeenAt.clear();
    firstBatchDispatched = false;
    for (const id of tweetStore.keys()) {
      pendingQueue.add(id);
    }
    recomputeStats();
    applyDecisionsToDom();
    renderHud();
    scheduleFlush(0);
  }

  // --- Listeners ---
  // 1. Receive pre-viewport GraphQL batches from MAIN-world page-interceptor.js
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.source !== MSG_SOURCE) return;
    if (Array.isArray(event.data.tweets)) {
      enqueueTweets(event.data.tweets);
    }
  });

  // 2. MutationObserver for newly mounted DOM tweets (applies cached verdicts instantly + fallback capture)
  let domScanTimer = null;
  const observer = new MutationObserver(() => {
    // Apply cached verdicts and Zero-Flash Veil synchronously on DOM insertion (0ms flash window)
    if (settings?.enabled) {
      applyDecisionsToDom();
    }
    if (domScanTimer) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      const articles = queryTweetArticles();
      const domFallbackBatch = [];
      for (const article of articles) {
        const tid = getTweetIdFromArticle(article);
        if (!tid) continue;
        if (decisions.has(tid)) {
          applyDecisionToArticle(article, tid);
        } else if (!tweetStore.has(tid)) {
          domFallbackBatch.push(extractTweetFromDom(article, tid));
        }
      }
      if (domFallbackBatch.length > 0) {
        enqueueTweets(domFallbackBatch);
      }
    }, 180);
  });

  // 3. Settings update broadcast from popup/background
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "SETTINGS_UPDATED" && msg.settings) {
      const promptChanged = settings && settings.filterPrompt !== msg.settings.filterPrompt;
      settings = msg.settings;
      if (promptChanged) {
        reEvaluateAll();
      } else {
        applyDecisionsToDom();
        renderHud();
      }
    }
  });

  // --- Init ---
  function waitForBody() {
    if (document.body) return Promise.resolve();
    return new Promise((resolve) => {
      const obs = new MutationObserver(() => {
        if (document.body) {
          obs.disconnect();
          resolve();
        }
      });
      obs.observe(document.documentElement, { childList: true });
    });
  }

  async function init() {
    try {
      const [state] = await Promise.all([
        chrome.runtime.sendMessage({ type: "GET_STATE" }),
        waitForBody()
      ]);
      if (!state) return;
      settings = state.settings;
      presets = state.presets || {};
      levelsioMeta = state.levelsioMeta || { count: 0 };
      stats.lastModel = settings.apiKey ? settings.model : "local-preview";
      renderHud();
      window.postMessage({ source: "KIMI_FEED_SHIELD_READY" }, "*");
      observer.observe(document.body, { childList: true, subtree: true });

      // Initial scan of any tweets already on screen
      const articles = queryTweetArticles();
      const initial = [];
      for (const a of articles) {
        const tid = getTweetIdFromArticle(a);
        if (tid && !tweetStore.has(tid)) initial.push(extractTweetFromDom(a, tid));
      }
      if (initial.length > 0) enqueueTweets(initial);
    } catch (_) {}
  }

  init();
})();
