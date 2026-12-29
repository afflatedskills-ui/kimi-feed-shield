# Kimi Feed Shield ⚡

Pre-viewport **semantic + multimodal (vision)** feed filter for X (`x.com`), powered by **Kimi K3.2 Flash** + an instant client-side AI-spammer shield.

## Why This Architecture Works
1. **Tier 0 — Instant Local Shield (`< 1ms`, `$0`, 100% X ToS-Safe):**
   - Local LRU verdict cache (`chrome.storage.local`) keyed by `tweet_id + rulesHash`.
   - Optional 1-click sync with `@levelsio`'s live community AI-spammer list (`blockedforaireply.levels.io/api/usernames.txt`, ~2,800+ handles) — hides posts **purely client-side** without sending automated block API calls to X.
   - Local keyword mute rules & per-handle allowlist.
2. **Tier 1 — Pre-Viewport GraphQL Interceptor (`MAIN` world):**
   - Hooks `fetch` and `XMLHttpRequest` for X's timeline/explore/search GraphQL payloads (`HomeTimeline`, `HomeLatestTimeline`, `ExplorePage`, `SearchTimeline`, `TweetDetail`, etc.) so upcoming posts (~20–35 per batch) are classified **before** React mounts them into the viewport.
   - `MutationObserver` fallback catches already-mounted DOM tweets.
3. **Tier 2 — Batched Multimodal Kimi K3.2 Flash Classifier:**
   - Fetches small `pbs.twimg.com` image/video-poster thumbnails in the MV3 Service Worker (CORS-free) and sends them with post text in batches of 8–12 posts.
   - Uses `reasoning_effort: "low"`, `max_tokens: 2400`, static system prompt prefix (for 98% prompt-cache discount), and provider-aware RPM throttling (supports BeatAPI Free 1 RPM, OpenRouter, Moonshot AI Direct, or custom OpenAI-compatible endpoints).

## Load Unpacked in Chrome / Chrome Canary
1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** → select `~/kimi-feed-shield`
4. Open `https://x.com/home`, click the **Kimi Feed Shield** icon in the toolbar, choose a preset or write your own natural-language filter rule, and paste your Kimi K3.2 Flash API key (or test immediately in Local Preview + `@levelsio` Spammer Shield mode).
