const $ = (id) => document.getElementById(id);

let state = null;

function setStatus(msg, isError = false) {
  const el = $("status");
  el.textContent = msg;
  el.style.color = isError ? "#f87171" : "#7dd3fc";
}

function renderPresets() {
  const container = $("preset-chips");
  container.innerHTML = "";
  for (const [key, preset] of Object.entries(state.presets || {})) {
    const btn = document.createElement("button");
    btn.className = `chip ${state.settings.presetKey === key ? "active" : ""}`;
    btn.textContent = preset.label;
    btn.addEventListener("click", () => {
      state.settings.presetKey = key;
      $("filterPrompt").value = preset.prompt;
      renderPresets();
    });
    container.appendChild(btn);
  }
}

function renderProviders() {
  const sel = $("providerKey");
  sel.innerHTML = "";
  for (const [key, p] of Object.entries(state.providers || {})) {
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = p.label;
    sel.appendChild(opt);
  }
  sel.value = state.settings.providerKey || "beatapi";
  sel.addEventListener("change", () => {
    const p = state.providers[sel.value];
    if (p) {
      $("apiEndpoint").value = p.endpoint;
      $("model").value = p.model;
    }
  });
}

function updateLevelsioText(meta) {
  if (meta && meta.count > 0) {
    $("levelsio-status").textContent = `${meta.count.toLocaleString()} spammer accounts loaded (client-side hide)`;
  } else {
    $("levelsio-status").textContent = "Click Sync to load @levelsio AI spammer list";
  }
}

async function init() {
  state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  const s = state.settings;
  $("enabled").checked = Boolean(s.enabled);
  $("filterPrompt").value = s.filterPrompt || "";
  $("visionEnabled").checked = Boolean(s.visionEnabled);
  $("videoEnabled").checked = Boolean(s.videoEnabled);
  $("zeroFlashVeil").checked = s.zeroFlashVeil !== false;
  $("levelsioListEnabled").checked = Boolean(s.levelsioListEnabled);
  $("hideHandlesInPill").checked = Boolean(s.hideHandlesInPill);
  $("hideReasonInPill").checked = Boolean(s.hideReasonInPill);
  $("displayMode").value = s.displayMode || "collapse";
  $("localMuteKeywords").value = s.localMuteKeywords || "";
  $("apiEndpoint").value = s.apiEndpoint || "";
  $("model").value = s.model || "";
  $("apiKey").value = s.apiKey || "";

  renderPresets();
  renderProviders();
  updateLevelsioText(state.levelsioMeta);
  setStatus(`Cache: ${state.cacheSize || 0} verdicts stored locally`);
}

$("btn-save").addEventListener("click", async () => {
  const next = {
    enabled: $("enabled").checked,
    presetKey: state.settings.presetKey,
    filterPrompt: $("filterPrompt").value.trim(),
    visionEnabled: $("visionEnabled").checked,
    videoEnabled: $("videoEnabled").checked,
    zeroFlashVeil: $("zeroFlashVeil").checked,
    levelsioListEnabled: $("levelsioListEnabled").checked,
    hideHandlesInPill: $("hideHandlesInPill").checked,
    hideReasonInPill: $("hideReasonInPill").checked,
    displayMode: $("displayMode").value,
    localMuteKeywords: $("localMuteKeywords").value.trim(),
    providerKey: $("providerKey").value,
    apiEndpoint: $("apiEndpoint").value.trim(),
    model: $("model").value.trim(),
    apiKey: $("apiKey").value.trim()
  };
  const resp = await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: next });
  if (resp?.ok) {
    state.settings = resp.settings;
    updateLevelsioText(resp.levelsioMeta);
    setStatus("Saved & applied to open X tabs!");
  } else {
    setStatus("Failed to save settings", true);
  }
});

$("btn-sync-list").addEventListener("click", async () => {
  setStatus("Syncing @levelsio AI spammer list…");
  const resp = await chrome.runtime.sendMessage({ type: "SYNC_LEVELSIO" });
  if (resp?.ok) {
    updateLevelsioText(resp);
    setStatus(`Synced ${resp.count.toLocaleString()} handles!`);
  } else {
    setStatus(`Sync failed: ${resp?.error || "network error"}`, true);
  }
});

$("btn-test").addEventListener("click", async () => {
  // Save current API fields first so test uses them
  await chrome.runtime.sendMessage({
    type: "SAVE_SETTINGS",
    settings: {
      providerKey: $("providerKey").value,
      apiEndpoint: $("apiEndpoint").value.trim(),
      model: $("model").value.trim(),
      apiKey: $("apiKey").value.trim()
    }
  });
  setStatus("Testing Kimi K3.2 Flash connection…");
  const resp = await chrome.runtime.sendMessage({ type: "TEST_CONNECTION" });
  if (resp?.error) {
    setStatus(`Error: ${resp.error}`, true);
  } else if (resp?.results?.length) {
    const r = resp.results[0];
    setStatus(`OK (${resp.latencyMs}ms): ${r.action} · ${r.category}`);
  } else {
    setStatus("Connected, but returned empty results", true);
  }
});

$("btn-clear-cache").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "CLEAR_CACHE" });
  setStatus("Decision cache cleared!");
});

init();
