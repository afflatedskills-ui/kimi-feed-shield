(() => {
  if (window.__KIMI_FEED_SHIELD_HOOKED__) return;
  window.__KIMI_FEED_SHIELD_HOOKED__ = true;

  const GQL_RE = /(?:\/i\/api\/graphql|\/graphql)\/[^/]+\/(HomeTimeline|HomeLatestTimeline|ExplorePage|GenericTimelineById|SearchTimeline|UserTweets|UserTweetsAndReplies|TweetDetail|ListLatestTweetsTimeline)/;
  const MSG_SOURCE = "KIMI_FEED_SHIELD_GQL";

  function extractTweetsFromPayload(data, endpointName) {
    const found = [];
    const seen = new Set();

    function unwrapTweet(res) {
      if (!res || typeof res !== "object") return null;
      if (res.__typename === "TweetWithVisibilityResults" && res.tweet) {
        return res.tweet;
      }
      if (res.__typename === "TweetTombstone") return null;
      return res;
    }

    function parseTweetNode(raw) {
      const res = unwrapTweet(raw);
      if (!res || !res.rest_id) return null;
      const id = String(res.rest_id);
      if (seen.has(id)) return null;
      seen.add(id);

      const legacy = res.legacy || {};
      const userRes = res.core?.user_results?.result || {};
      const screenName =
        userRes.core?.screen_name ||
        userRes.legacy?.screen_name ||
        "";
      const displayName =
        userRes.core?.name ||
        userRes.legacy?.name ||
        "";

      // Note: long-form Note Tweets store full text in note_tweet.note_tweet_results.result.text
      const noteText = res.note_tweet?.note_tweet_results?.result?.text || "";
      const fullText = noteText || legacy.full_text || "";

      // Quoted & retweeted tweet nodes (2026 X uses quoted_tweet_results alongside legacy quoted_status_result)
      const qRes = unwrapTweet(res.quoted_tweet_results?.result || res.quoted_status_result?.result);
      const rtRes = unwrapTweet(res.retweeted_status_result?.result || legacy.retweeted_status_result?.result);
      const quotedText = qRes?.note_tweet?.note_tweet_results?.result?.text || qRes?.legacy?.full_text || "";

      // Media URLs (photos + video poster thumbnails) + lowest-bitrate MP4 video variants
      // 2026 X GraphQL stores media in top-level `res.media_entities2` (with legacy fallback)
      const mediaSources = [
        ...(Array.isArray(res.media_entities2) ? res.media_entities2 : []),
        ...(Array.isArray(legacy.extended_entities?.media) ? legacy.extended_entities.media : []),
        ...(Array.isArray(legacy.entities?.media) ? legacy.entities.media : []),
        ...(Array.isArray(rtRes?.media_entities2) ? rtRes.media_entities2 : []),
        ...(Array.isArray(rtRes?.legacy?.extended_entities?.media) ? rtRes.legacy.extended_entities.media : []),
        ...(Array.isArray(qRes?.media_entities2) ? qRes.media_entities2 : [])
      ];
      const mediaUrls = [];
      const mediaTypes = [];
      const videoUrls = [];
      const seenMedia = new Set();
      const seenVid = new Set();
      for (const m of mediaSources) {
        if (!m || typeof m !== "object") continue;
        const imgUrl = m.media_url_https || m.media_url || "";
        if (imgUrl && !seenMedia.has(imgUrl)) {
          seenMedia.add(imgUrl);
          mediaUrls.push(imgUrl);
          mediaTypes.push(m.type || "photo");
        }
        if (m.video_info && Array.isArray(m.video_info.variants)) {
          const mp4s = m.video_info.variants
            .filter((v) => v && v.content_type === "video/mp4" && v.url)
            .sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
          if (mp4s.length > 0 && !seenVid.has(mp4s[0].url)) {
            seenVid.add(mp4s[0].url);
            videoUrls.push(mp4s[0].url);
          }
        }
      }

      // Also check card thumbnails if no standard media
      if (mediaUrls.length === 0 && res.card?.legacy?.binding_values) {
        for (const bv of res.card.legacy.binding_values) {
          const imgUrl = bv?.value?.image_value?.url;
          if (imgUrl && imgUrl.startsWith("https://pbs.twimg.com/")) {
            mediaUrls.push(imgUrl);
            mediaTypes.push("card_image");
            break;
          }
        }
      }

      return {
        id,
        screenName: screenName.toLowerCase(),
        displayHandle: screenName,
        displayName,
        text: fullText.slice(0, 900),
        quotedText: quotedText.slice(0, 400),
        mediaUrls: mediaUrls.slice(0, 2),
        mediaTypes: mediaTypes.slice(0, 2),
        videoUrls: videoUrls.slice(0, 1),
        isReply: Boolean(legacy.in_reply_to_status_id_str),
        endpoint: endpointName,
        capturedAt: Date.now()
      };
    }

    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i]);
        return;
      }
      if (node.tweet_results && typeof node.tweet_results === "object") {
        const parsed = parseTweetNode(node.tweet_results.result);
        if (parsed) found.push(parsed);
      }
      for (const k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) {
          walk(node[k]);
        }
      }
    }

    try {
      walk(data);
    } catch (_) {
      // Never break X's own rendering
    }
    return found;
  }

  const earlyBatches = [];
  let contentReady = false;
  window.addEventListener("message", (event) => {
    if (event.source === window && event.data && event.data.source === "KIMI_FEED_SHIELD_READY") {
      contentReady = true;
      while (earlyBatches.length > 0) {
        window.postMessage(earlyBatches.shift(), "*");
      }
    }
  });

  function dispatchBatch(url, jsonText) {
    const match = GQL_RE.exec(url);
    if (!match) return;
    try {
      const data = JSON.parse(jsonText);
      const tweets = extractTweetsFromPayload(data, match[1]);
      if (tweets.length > 0) {
        const msg = {
          source: MSG_SOURCE,
          endpoint: match[1],
          tweets
        };
        if (!contentReady) {
          earlyBatches.push(msg);
          if (earlyBatches.length > 12) earlyBatches.shift();
        }
        window.postMessage(msg, "*");
      }
    } catch (_) {
      // Ignore malformed/partial responses
    }
  }

  // 1. Hook window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (...args) {
      const resp = await origFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
        if (GQL_RE.test(reqUrl) && resp.ok) {
          resp.clone().text().then((txt) => dispatchBatch(reqUrl, txt)).catch(() => {});
        }
      } catch (_) {}
      return resp;
    };
  }

  // 2. Hook XMLHttpRequest (X still uses XHR for some GraphQL timeline requests)
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__kfsUrl = typeof url === "string" ? url : String(url || "");
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__kfsUrl && GQL_RE.test(this.__kfsUrl)) {
      this.addEventListener("load", () => {
        try {
          if (this.status >= 200 && this.status < 300 && typeof this.responseText === "string") {
            dispatchBatch(this.__kfsUrl, this.responseText);
          }
        } catch (_) {}
      });
    }
    return origSend.apply(this, args);
  };
})();
