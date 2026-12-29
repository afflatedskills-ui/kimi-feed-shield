// Kimi Feed Shield — MV3 Service Worker
// 3-Tier Hybrid Decision Engine:
//   Tier 0: Local LRU cache + @levelsio AI-spammer list + local keyword rules (<1ms, $0)
//   Tier 1: Pre-viewport batch queue from MAIN-world GraphQL interceptor
//   Tier 2: Batched Multimodal Kimi K3.2 Flash classifier (text + pbs.twimg.com thumbnails)

export const PROVIDER_PRESETS = {
  beatapi: {
    label: "BeatAPI Free (Kimi K3.2 Flash)",
    endpoint: "https://direct.beatapi.io/v1/chat/completions",
    model: "kimi-k3.2-flash-free",
    minIntervalMs: 3000,
    maxBatchSize: 10,
    useReasoningEffort: true
  },
  openrouter: {
    label: "OpenRouter (moonshotai/kimi-k3.2-flash)",
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    model: "moonshotai/kimi-k3.2-flash",
    minIntervalMs: 1200,
    maxBatchSize: 8,
    useReasoningEffort: true
  },
  moonshot: {
    label: "Moonshot AI Direct (kimi-k3.2-flash)",
    endpoint: "https://api.moonshot.ai/v1/chat/completions",
    model: "kimi-k3.2-flash",
    minIntervalMs: 1200,
    maxBatchSize: 8,
    useReasoningEffort: true
  },
  custom: {
    label: "Custom OpenAI-Compatible Endpoint",
    endpoint: "https://direct.beatapi.io/v1/chat/completions",
    model: "kimi-k3.2-flash",
    minIntervalMs: 1500,
    maxBatchSize: 8,
    useReasoningEffort: true
  }
};

export const FILTER_PRESETS = {
  no_3d_ai_slop: {
    label: "No 3D AI Art & Slop",
    prompt:
      "Hide synthetic 3D AI-generated artwork, glossy CGI/plastic AI renders, AI-generated clickbait portraits, and low-effort AI slop posts. Keep real human photography, authentic 3D/Blender artist breakdowns, coding demos, and original human writing."
  },
  no_engagement_bait: {
    label: "No Engagement Bait",
    prompt:
      "Hide rage-bait, 'comment X and I will DM you', fake giveaways, copy-pasted viral thread hooks ('Here are 10 AI tools that will replace...'), and generic AI reply-guy comments. Keep substantive insights, original demos, and genuine discussions."
  },
  builders_only: {
    label: "Builders & Tech Only",
    prompt:
      "Hide celebrity drama, political outrage, sports gossip, crypto pump schemes, and 3D AI slop. Keep indie hackers, software engineering, AI research, product launches, and hardware/design craft."
  },
  clean_all: {
    label: "Full Clean Feed (AI Slop + Bait)",
    prompt:
      "STRICTLY HIDE: (1) 3D AI-generated artwork/slop and glossy plastic CGI-style AI renders; (2) AI-generated clickbait images/thumbnails; (3) giveaway or urgency engagement-bait ('comment X and I'll DM you', 'comment X for link', 'Hurry! Act fast!', fake giveaways, 'follow + repost to enter'); (4) automated, generic AI reply-guy spam. CONSERVATIVE KEEP: keep normal human or developer opinions, hot takes, jokes, memes from real people, code/tech demos, genuine discussions, original human art/photography, and real news — even if blunt, snarky, or controversial. When unsure, keep."
  }
};

const DEFAULT_SETTINGS = {
  enabled: true,
  displayMode: "collapse", // "collapse" | "blur"
  hideHandlesInPill: true,
  hideReasonInPill: false,
  presetKey: "clean_all",
  filterPrompt: FILTER_PRESETS.clean_all.prompt,
  visionEnabled: true,
  videoEnabled: true,
  zeroFlashVeil: true,
  levelsioListEnabled: true,
  localMuteKeywords: "",
  allowlistHandles: [],
  providerKey: "beatapi",
  apiEndpoint: PROVIDER_PRESETS.beatapi.endpoint,
  model: PROVIDER_PRESETS.beatapi.model,
  apiKey: "",
  demoHeuristicFallback: true,
  showHud: true
};

const LEVELSIO_URL = "https://blockedforaireply.levels.io/api/usernames.txt";
const CACHE_KEY = "kfs_decision_cache_v1";
const SPAM_LIST_KEY = "kfs_levelsio_list_v1";
const SETTINGS_KEY = "kfs_settings_v1";
const MAX_CACHE_ENTRIES = 4000;

let levelsioSet = new Set();
let levelsioMeta = { count: 0, updatedAt: 0 };
let decisionCache = {};
let lastApiCallAt = 0;

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

async function getSettings() {
  const res = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(res[SETTINGS_KEY] || {}) };
}

async function saveSettings(partial) {
  const cur = await getSettings();
  const next = { ...cur, ...partial };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

async function loadStateFromStorage() {
  const res = await chrome.storage.local.get([CACHE_KEY, SPAM_LIST_KEY]);
  if (res[CACHE_KEY] && typeof res[CACHE_KEY] === "object") {
    decisionCache = res[CACHE_KEY];
  }
  if (res[SPAM_LIST_KEY] && Array.isArray(res[SPAM_LIST_KEY].handles)) {
    levelsioSet = new Set(res[SPAM_LIST_KEY].handles);
    levelsioMeta = {
      count: res[SPAM_LIST_KEY].handles.length,
      updatedAt: res[SPAM_LIST_KEY].updatedAt || 0
    };
  }
}

async function persistCache() {
  const keys = Object.keys(decisionCache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    // Evict oldest entries
    keys.sort((a, b) => (decisionCache[a].ts || 0) - (decisionCache[b].ts || 0));
    const toRemove = keys.slice(0, keys.length - MAX_CACHE_ENTRIES + 200);
    for (const k of toRemove) delete decisionCache[k];
  }
  await chrome.storage.local.set({ [CACHE_KEY]: decisionCache });
}

async function syncLevelsioList(force = false) {
  if (!force && levelsioSet.size > 0 && Date.now() - levelsioMeta.updatedAt < 12 * 3600 * 1000) {
    return { ok: true, ...levelsioMeta, cached: true };
  }
  try {
    const resp = await fetch(LEVELSIO_URL, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    const handles = text
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/^@/, "").toLowerCase())
      .filter(Boolean);
    levelsioSet = new Set(handles);
    levelsioMeta = { count: handles.length, updatedAt: Date.now() };
    await chrome.storage.local.set({
      [SPAM_LIST_KEY]: { handles, updatedAt: levelsioMeta.updatedAt }
    });
    return { ok: true, ...levelsioMeta, cached: false };
  } catch (err) {
    return { ok: false, error: err.message, ...levelsioMeta };
  }
}

// Convert pbs.twimg.com URL to a small (~15-30KB) thumbnail and encode as base64 data URI
async function fetchImageAsDataUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.endsWith("twimg.com")) {
      u.searchParams.set("format", "jpg");
      u.searchParams.set("name", "small");
    }
    const resp = await fetch(u.toString());
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (blob.size > 450 * 1024) return null; // Skip oversized media
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    const mime = blob.type && blob.type.startsWith("image/") ? blob.type : "image/jpeg";
    return `data:${mime};base64,${btoa(binary)}`;
  } catch (_) {
    return null;
  }
}

// Fetch lowest-bitrate X MP4 video (capped at 3.5MB) and encode as base64 data URI for Kimi K3.2 Flash native video_url
async function fetchVideoAsDataUrl(rawUrl, maxBytes = 3.5 * 1024 * 1024) {
  try {
    const resp = await fetch(rawUrl);
    if (!resp.ok) return null;
    const lenHdr = Number(resp.headers.get("content-length") || 0);
    if (lenHdr > maxBytes) return null;
    const blob = await resp.blob();
    if (blob.size === 0 || blob.size > maxBytes) return null;
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return `data:video/mp4;base64,${btoa(binary)}`;
  } catch (_) {
    return null;
  }
}

// Fast local heuristic preview (used ONLY when no API key is configured and demoHeuristicFallback is ON)
function evaluateDemoHeuristic(tweet, settings) {
  const text = `${tweet.text || ""} ${tweet.quotedText || ""}`.toLowerCase();
  const baitPatterns = [
    /comment\s+["']?\w+["']?\s+(and|to)\s+(i'?ll|get|receive)\s+(dm|send)/i,
    /drop\s+a\s+["']?\w+["']?\s+below/i,
    /bookmark\s+this\s+(before|thread|now)/i,
    /stop\s+using\s+chatgpt/i,
    /here\s+are\s+\d+\s+ai\s+tools/i,
    /you'?re\s+using\s+ai\s+wrong/i,
    /follow\s+\+\s+like\s+\+\s+repost/i,
    /midjourney|3d\s+ai\s+art|ai\s+generated\s+3d|prompt\s+in\s+alt/i
  ];
  for (const re of baitPatterns) {
    if (re.test(text)) {
      return {
        id: tweet.id,
        action: settings.displayMode === "blur" ? "blur" : "hide",
        category: /3d|midjourney|prompt/i.test(text) ? "3D AI Art (Preview)" : "Engagement Bait (Preview)",
        confidence: 0.84,
        reason: "Matched local preview pattern (add Kimi K3.2 Flash API key for full semantic + vision filtering)",
        tier: "demo_heuristic"
      };
    }
  }
  return {
    id: tweet.id,
    action: "keep",
    category: "Keep",
    confidence: 0.7,
    reason: "Passed preview check",
    tier: "demo_heuristic"
  };
}

// Tier 0 deterministic check: cache, allowlist, @levelsio spam list, local keywords
function checkTier0(tweet, settings, rulesHash) {
  const allowSet = new Set((settings.allowlistHandles || []).map((h) => h.toLowerCase()));
  if (tweet.screenName && allowSet.has(tweet.screenName.toLowerCase())) {
    return {
      id: tweet.id,
      action: "keep",
      category: "Allowlisted",
      confidence: 1.0,
      reason: `@${tweet.displayHandle || tweet.screenName} is in your allowlist`,
      tier: "tier0_allowlist"
    };
  }

  if (settings.levelsioListEnabled && tweet.screenName && levelsioSet.has(tweet.screenName.toLowerCase())) {
    return {
      id: tweet.id,
      action: settings.displayMode === "blur" ? "blur" : "hide",
      category: "AI Spammer List",
      confidence: 0.99,
      reason: `Listed on @levelsio community AI-reply spammer list (${levelsioSet.size.toLocaleString()} accounts)`,
      tier: "tier0_levelsio"
    };
  }

  const kwRaw = (settings.localMuteKeywords || "").trim();
  if (kwRaw) {
    const kws = kwRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const haystack = `${tweet.text || ""} ${tweet.quotedText || ""}`.toLowerCase();
    for (const kw of kws) {
      if (haystack.includes(kw)) {
        return {
          id: tweet.id,
          action: settings.displayMode === "blur" ? "blur" : "hide",
          category: "Keyword Rule",
          confidence: 1.0,
          reason: `Matched local keyword "${kw}"`,
          tier: "tier0_keyword"
        };
      }
    }
  }

  const cacheKey = `${tweet.id}:${rulesHash}`;
  if (decisionCache[cacheKey]) {
    return { ...decisionCache[cacheKey], tier: "tier0_cache" };
  }

  return null;
}

// Static prefix kept identical across calls for 98% Kimi K3.2 Flash prompt-cache savings!
const SYSTEM_PROMPT_PREFIX = `You are Kimi Feed Shield, a fast, accurate multimodal social-feed classifier for X (Twitter).
Your job is to evaluate a batch of posts (text + optional attached images) against the user's filter rules.
Rules:
1. Be well-calibrated and conservative on people: normal human or developer opinions, criticism, snark, jokes, memes, and news commentary are NOT spam — choose "keep" unless they clearly match the filter rules. When genuinely unsure, choose "keep".
2. Strictly enforce hides for clear synthetic 3D AI artwork/slop, AI clickbait images, urgency/giveaway engagement-bait ('comment X for DM', 'Hurry! Act fast!'), and automated AI reply spam. When images are attached, inspect them carefully for glossy plastic 3D AI renders and clickbait visuals even if the caption is short or empty.
3. Return ONLY a valid JSON object with a single key "results" containing an array of objects, one per input post id, in this exact schema:
{"results":[{"id":"<tweet_id>","action":"keep"|"hide"|"blur","category":"<2-3 word label>","confidence":0.0-1.0,"reason":"<max 12 words>"}]}
No markdown fences, no commentary outside the JSON.`;

async function callKimiClassifier(tweets, settings, options = {}) {
  const preset = PROVIDER_PRESETS[settings.providerKey] || PROVIDER_PRESETS.custom;
  const endpoint = (settings.apiEndpoint || preset.endpoint).trim();
  const model = (settings.model || preset.model).trim();
  const apiKey = (settings.apiKey || "").trim();

  if (!apiKey) {
    if (settings.demoHeuristicFallback) {
      return {
        results: tweets.map((t) => evaluateDemoHeuristic(t, settings)),
        latencyMs: 1,
        model: "local-preview",
        mode: "demo"
      };
    }
    return { error: "No API key configured", results: [] };
  }

  // Respect provider RPM (e.g., BeatAPI 1 RPM free tier)
  const minInterval = preset.minIntervalMs || 1200;
  const elapsed = Date.now() - lastApiCallAt;
  if (lastApiCallAt > 0 && elapsed < minInterval) {
    return {
      rateLimited: true,
      retryAfterMs: minInterval - elapsed,
      results: []
    };
  }
  lastApiCallAt = Date.now();

  // Build multimodal user content
  const userContent = [];
  const defaultHideAction = settings.displayMode === "blur" ? "blur" : "hide";
  userContent.push({
    type: "text",
    text: `USER FILTER RULES (use action="${defaultHideAction}" for filtered posts, "keep" otherwise):\n${settings.filterPrompt}\n\nPOSTS TO CLASSIFY (${tweets.length}):`
  });

  const fastViewport = Boolean(options.fastViewport);
  const MAX_IMAGES_PER_BATCH = fastViewport ? 4 : 6;
  const MAX_VIDEOS_PER_BATCH = fastViewport ? 0 : 2;

  // Plan media slots up front and download ALL images/videos concurrently via Promise.all
  let plannedVideos = 0;
  let plannedImages = 0;
  const mediaJobs = tweets.map(async (t) => {
    const canVideo =
      settings.visionEnabled &&
      settings.videoEnabled &&
      !fastViewport &&
      t.videoUrls?.length > 0 &&
      plannedVideos < MAX_VIDEOS_PER_BATCH;

    if (canVideo) {
      plannedVideos++;
      const videoDataUrl = await fetchVideoAsDataUrl(t.videoUrls[0]);
      if (videoDataUrl) return { type: "video_url", url: videoDataUrl };
      // Automatic fallback to poster thumbnail if MP4 > 3.5 MB or fetch failed
      if (t.mediaUrls?.length > 0 && plannedImages < MAX_IMAGES_PER_BATCH) {
        plannedImages++;
        const imgUrl = await fetchImageAsDataUrl(t.mediaUrls[0]);
        if (imgUrl) return { type: "image_url", url: imgUrl };
      }
      return null;
    }

    if (settings.visionEnabled && t.mediaUrls?.length > 0 && plannedImages < MAX_IMAGES_PER_BATCH) {
      plannedImages++;
      const imgUrl = await fetchImageAsDataUrl(t.mediaUrls[0]);
      if (imgUrl) return { type: "image_url", url: imgUrl };
    }
    return null;
  });

  const resolvedMedia = await Promise.all(mediaJobs);
  let attachedImages = 0;
  let attachedVideos = 0;

  for (let i = 0; i < tweets.length; i++) {
    const t = tweets[i];
    const desc = [
      `---`,
      `ID: ${t.id}`,
      `Author: @${t.displayHandle || t.screenName || "unknown"} (${t.displayName || ""})`,
      `Text: ${t.text || "(no text)"}`,
      t.quotedText ? `Quoted: ${t.quotedText}` : null,
      t.mediaUrls?.length ? `Media count: ${t.mediaUrls.length} (${(t.mediaTypes || []).join(",")})` : null
    ]
      .filter(Boolean)
      .join("\n");
    userContent.push({ type: "text", text: desc });

    const media = resolvedMedia[i];
    if (media?.type === "video_url") {
      attachedVideos++;
      userContent.push({ type: "video_url", video_url: { url: media.url } });
    } else if (media?.type === "image_url") {
      attachedImages++;
      userContent.push({ type: "image_url", image_url: { url: media.url } });
    }
  }

  const payload = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT_PREFIX },
      { role: "user", content: userContent }
    ],
    // Kimi K3.2 Flash best practices:
    // - max_tokens >= 2000 (required by BeatAPI and prevents reasoning truncation)
    // - reasoning_effort: "low" (never "off"/"none" which returns 400 on K3.2 Flash)
    // - omit custom temperature/top_p (K3.2 Flash rejects custom sampling params on some providers)
    max_tokens: 2400
  };

  if (preset.useReasoningEffort) {
    payload.reasoning_effort = "low";
  }

  const t0 = Date.now();
  const controller = new AbortController();
  const fetchTimeout = setTimeout(() => controller.abort(), 18000);
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(fetchTimeout);
    return { error: err?.name === "AbortError" ? "API timeout (18s)" : String(err), results: [], latencyMs: Date.now() - t0 };
  }
  clearTimeout(fetchTimeout);

  const latencyMs = Date.now() - t0;
  if (resp.status === 429) {
    return {
      rateLimited: true,
      retryAfterMs: 12000,
      latencyMs,
      results: []
    };
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    return {
      error: `API HTTP ${resp.status}: ${errText.slice(0, 180)}`,
      latencyMs,
      results: []
    };
  }

  const json = await resp.json();
  const content = json.choices?.[0]?.message?.content || "";

  // Extract JSON safely even if wrapped in markdown fences
  let parsed = null;
  try {
    const cleaned = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    parsed = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
  } catch (e) {
    return {
      error: `JSON parse failed: ${e.message}`,
      latencyMs,
      results: []
    };
  }

  const arr = Array.isArray(parsed?.results) ? parsed.results : Array.isArray(parsed) ? parsed : [];
  const normalized = arr
    .filter((r) => r && r.id)
    .map((r) => ({
      id: String(r.id),
      action: r.action === "hide" || r.action === "blur" ? r.action : "keep",
      category: String(r.category || "Filtered").slice(0, 32),
      confidence: typeof r.confidence === "number" ? r.confidence : 0.85,
      reason: String(r.reason || "").slice(0, 140),
      tier: "tier2_kimi_flash",
      ts: Date.now()
    }));

  return {
    results: normalized,
    latencyMs,
    model,
    attachedImages,
    attachedVideos,
    usage: json.usage || null
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  await loadStateFromStorage();
  const settings = await getSettings();
  if (settings.levelsioListEnabled) {
    syncLevelsioList(false);
  }
  chrome.alarms.create("kfs_sync_levelsio", { periodInMinutes: 720 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "kfs_sync_levelsio") {
    syncLevelsioList(true);
  }
});

const readyPromise = loadStateFromStorage();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await readyPromise;

    if (msg.type === "GET_STATE") {
      const settings = await getSettings();
      if (settings.levelsioListEnabled && levelsioSet.size === 0) {
        await syncLevelsioList(false);
      }
      sendResponse({
        settings,
        presets: FILTER_PRESETS,
        providers: PROVIDER_PRESETS,
        levelsioMeta,
        cacheSize: Object.keys(decisionCache).length
      });
      return;
    }

    if (msg.type === "SAVE_SETTINGS") {
      const next = await saveSettings(msg.settings || {});
      if (next.levelsioListEnabled && levelsioSet.size === 0) {
        await syncLevelsioList(false);
      }
      // Notify active X tabs to re-apply rules
      const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
      for (const tab of tabs) {
        chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_UPDATED", settings: next }).catch(() => {});
      }
      sendResponse({ ok: true, settings: next, levelsioMeta });
      return;
    }

    if (msg.type === "SYNC_LEVELSIO") {
      const res = await syncLevelsioList(true);
      sendResponse(res);
      return;
    }

    if (msg.type === "CLEAR_CACHE") {
      decisionCache = {};
      await chrome.storage.local.remove(CACHE_KEY);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "ALLOW_HANDLE") {
      const handle = String(msg.handle || "").replace(/^@/, "").toLowerCase();
      if (handle) {
        const settings = await getSettings();
        const set = new Set(settings.allowlistHandles || []);
        set.add(handle);
        const next = await saveSettings({ allowlistHandles: [...set] });
        sendResponse({ ok: true, settings: next });
        return;
      }
      sendResponse({ ok: false });
      return;
    }

    if (msg.type === "CLASSIFY_BATCH") {
      const settings = await getSettings();
      if (!settings.enabled) {
        sendResponse({ decisions: [], disabled: true });
        return;
      }
      if (settings.levelsioListEnabled && levelsioSet.size === 0) {
        await syncLevelsioList(false);
      }

      const rulesHash = hashString(`${settings.filterPrompt}|${settings.displayMode}|${settings.visionEnabled}|${settings.videoEnabled}`);
      const tweets = Array.isArray(msg.tweets) ? msg.tweets : [];
      const instantDecisions = [];
      const needLlm = [];

      for (const t of tweets) {
        const t0Res = checkTier0(t, settings, rulesHash);
        if (t0Res) {
          instantDecisions.push(t0Res);
        } else {
          needLlm.push(t);
        }
      }

      if (needLlm.length === 0) {
        sendResponse({ decisions: instantDecisions, latencyMs: 0, fromTier0Only: true });
        return;
      }

      const preset = PROVIDER_PRESETS[settings.providerKey] || PROVIDER_PRESETS.custom;
      const batch = needLlm.slice(0, preset.maxBatchSize || 10);
      const llmRes = await callKimiClassifier(batch, settings, { fastViewport: Boolean(msg.fastViewport) });

      if (llmRes.results && llmRes.results.length > 0 && llmRes.mode !== "demo") {
        for (const r of llmRes.results) {
          decisionCache[`${r.id}:${rulesHash}`] = r;
        }
        persistCache().catch(() => {});
      }

      sendResponse({
        decisions: [...instantDecisions, ...(llmRes.results || [])],
        latencyMs: llmRes.latencyMs || 0,
        model: llmRes.model || settings.model,
        rateLimited: Boolean(llmRes.rateLimited),
        retryAfterMs: llmRes.retryAfterMs || 0,
        error: llmRes.error || null,
        attachedImages: llmRes.attachedImages || 0,
        attachedVideos: llmRes.attachedVideos || 0
      });
      return;
    }

    if (msg.type === "TEST_CONNECTION") {
      const settings = await getSettings();
      const testTweet = {
        id: "test_001",
        screenName: "demo_ai_bot",
        displayHandle: "demo_ai_bot",
        displayName: "AI Growth Guru",
        text: "STOP using ChatGPT! Here are 10 insane AI tools. Comment 'AI' and I'll DM you the secret list!",
        quotedText: "",
        mediaUrls: [],
        mediaTypes: []
      };
      // Temporarily bypass RPM gate for explicit user test
      lastApiCallAt = 0;
      const res = await callKimiClassifier([testTweet], { ...settings, demoHeuristicFallback: false });
      sendResponse(res);
      return;
    }
  })();
  return true;
});
