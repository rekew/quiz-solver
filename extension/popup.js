const DEFAULTS = {
  provider: "compat",
  mode: "fill",
  showNotes: false,
  showToasts: false,
  showLog: true,
  includeImages: true,
  geminiKey: "",
  geminiModel: "gemini-flash-latest",
  geminiAutoFallback: true,
  anthropicKey: "",
  claudeModel: "claude-opus-5-5",
  effort: "high",
  compatKey: "",
  compatBaseUrl: "https://api.groq.com/openai/v1",
  compatModel: "openai/gpt-oss-120b",
  compatFallbackModel: "openai/gpt-oss-20b",
  deepseekKey: "",
  deepseekModel: "deepseek-chat",
};
const FIELDS = Object.keys(DEFAULTS);
const KEY_FIELD = { gemini: "geminiKey", claude: "anthropicKey", compat: "compatKey", deepseek: "deepseekKey" };
const BUILT_IN_HOSTS = ["openrouter.ai", "api.groq.com"];
const PROVIDER_ORIGINS = {
  gemini: ["https://generativelanguage.googleapis.com/*", "https://*.googleusercontent.com/*"],
  claude: ["https://api.anthropic.com/*"],
  deepseek: ["https://api.deepseek.com/*"],
  compat: ["https://api.groq.com/*"],
};
const $ = (id) => document.getElementById(id);
const status = (t) => ($("status").textContent = t);
let currentLayer = null;

// ---------- Solver UI ----------

function showProviderSection() {
  const p = $("provider").value;
  document.querySelectorAll(".section").forEach((s) => (s.hidden = s.dataset.provider !== p));
}

function syncPreset() {
  const url = $("compatBaseUrl").value.trim();
  const match = [...$("compatPreset").options].find((o) => o.value === url);
  $("compatPreset").value = match ? url : "custom";
}

async function load() {
  const s = await chrome.storage.local.get(DEFAULTS);
  for (const k of FIELDS) {
    const el = $(k);
    if (el.type === "checkbox") el.checked = !!s[k];
    else el.value = s[k];
  }
  showProviderSection();
  syncPreset();
}

async function save() {
  const data = {};
  for (const k of FIELDS) {
    const el = $(k);
    data[k] = el.type === "checkbox" ? el.checked : el.value.trim();
  }
  await chrome.storage.local.set(data);
}

/** AI providers are optional host permissions so the default extension shows no site access at all. */
async function ensureProviderPermissions() {
  const provider = $("provider").value;
  const origins = [...(PROVIDER_ORIGINS[provider] || [])];
  if (provider === "compat") {
    let u;
    try {
      u = new URL($("compatBaseUrl").value.trim());
      if (u.protocol !== "https:") throw new Error();
    } catch {
      status("Enter a valid https:// base URL.");
      return false;
    }
    if (u.hostname === "openrouter.ai") origins[0] = "https://openrouter.ai/*";
    else if (!BUILT_IN_HOSTS.includes(u.hostname)) origins.push(`${u.origin}/*`);
  }
  try {
    const granted = await chrome.permissions.request({ origins });
    if (!granted) status("Permission to reach that AI provider was denied.");
    return granted;
  } catch (err) {
    status(`Could not request AI provider access: ${err.message}`);
    return false;
  }
}

async function sendToTab(message, quiet = false) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith("https://docs.google.com/forms/")) {
    if (!quiet) status("Open a Google Form first.");
    return null;
  }
  try {
    return await chrome.tabs.sendMessage(tab.id, message);
  } catch {
    if (!quiet) status("Reload the form page, then try again.");
    return null;
  }
}

async function loadGeminiModels() {
  const key = $("geminiKey").value.trim();
  if (!key) return status("Paste your Gemini API key first.");
  if (!(await ensureProviderPermissions())) return;
  status("Loading models…");
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
      headers: { "x-goog-api-key": key },
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `Error ${res.status}`);
    const models = (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent") && /^models\/gemini/.test(m.name))
      .filter((m) => !/image|tts|audio|live|embedding|robotics/i.test(m.name));
    const list = $("geminiModels");
    list.innerHTML = "";
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.name.replace(/^models\//, "");
      opt.textContent = m.displayName || opt.value;
      list.appendChild(opt);
    }
    status(`${models.length} models available. Click the Model box to pick one.`);
  } catch (err) {
    status(`Could not load models: ${err.message}`);
  }
}

async function loadCompatModels() {
  const key = $("compatKey").value.trim();
  if (!key) return status("Paste your API key first.");
  if (!(await ensureProviderPermissions())) return;
  status("Loading models…");
  try {
    const base = $("compatBaseUrl").value.trim().replace(/\/+$/, "");
    const res = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `Error ${res.status}`);
    const models = (data.data || [])
      .map((m) => m.id)
      .filter((id) => id && !/whisper|tts|guard|embed|orpheus|playai|distil/i.test(id))
      .sort();
    for (const listId of ["compatModels", "compatFallbackModels"]) {
      const list = $(listId);
      list.innerHTML = "";
      for (const id of models) {
        const opt = document.createElement("option");
        opt.value = id;
        list.appendChild(opt);
      }
    }
    status(`${models.length} models available. Click a Model box to pick one.`);
  } catch (err) {
    status(`Could not load models: ${err.message}`);
  }
}

// ---------- SiteTuner cover UI ----------

const TUNER_DEFAULTS = { theme: "off", font: 100, width: "default", hideImages: false };
const tunerStatus = (t) => ($("tunerStatus").textContent = t);
let tunerTab = null;
let tunerHost = null;
let tunerSettings = { ...TUNER_DEFAULTS };
let tunerSites = {};
let tunerApplied = {};

function tunerBuildCss(s) {
  const parts = [];
  if (s.theme === "dark") {
    parts.push("html{filter:invert(1) hue-rotate(180deg) !important}");
    parts.push("img,video,picture,canvas,svg{filter:invert(1) hue-rotate(180deg) !important}");
  } else if (s.theme === "sepia") {
    parts.push("html{filter:sepia(0.55) contrast(0.95) brightness(1.03) !important}");
  } else if (s.theme === "contrast") {
    parts.push("html{filter:contrast(1.3) saturate(1.15) !important}");
  }
  const font = Number(s.font) || 100;
  if (font !== 100) parts.push(`html{font-size:${font}% !important}`);
  if (s.width === "wide") {
    parts.push("body{max-width:1400px !important;margin-left:auto !important;margin-right:auto !important}");
  } else if (s.width === "narrow") {
    parts.push("body{max-width:760px !important;margin-left:auto !important;margin-right:auto !important}");
  }
  if (s.hideImages) parts.push("img,picture,video{visibility:hidden !important}");
  return parts.join("\n");
}

function tunerRenderControls() {
  $("tunerFont").value = String(tunerSettings.font);
  $("tunerFontVal").textContent = `${tunerSettings.font}%`;
  $("tunerWidth").value = tunerSettings.width;
  $("tunerHideImages").checked = !!tunerSettings.hideImages;
  document.querySelectorAll("#tunerTheme button").forEach((b) => b.classList.toggle("on", b.dataset.theme === tunerSettings.theme));
}

async function tunerApply() {
  if (!tunerTab || !tunerHost) return;
  const tabId = tunerTab.id;
  const prev = tunerApplied[String(tabId)];
  const css = tunerBuildCss(tunerSettings);
  if (prev) {
    try {
      await chrome.scripting.removeCSS({ target: { tabId }, css: prev });
    } catch {
      /* page was reloaded or the CSS is already gone */
    }
  }
  delete tunerApplied[String(tabId)];
  try {
    if (css) {
      await chrome.scripting.insertCSS({ target: { tabId }, css });
      tunerApplied[String(tabId)] = css;
    }
    await chrome.storage.session.set({ siteTunerApplied: tunerApplied });
    tunerStatus(css ? `Styles applied to ${tunerHost}.` : `Default styles on ${tunerHost}.`);
  } catch (err) {
    tunerStatus(`Could not style this page: ${err.message}`);
  }
}

async function tunerSave() {
  if (!tunerHost) return;
  tunerSites[tunerHost] = { ...tunerSettings };
  await chrome.storage.local.set({ siteTunerSites: tunerSites });
  await tunerApply();
}

async function initTuner() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const [local, session] = await Promise.all([
    chrome.storage.local.get({ siteTunerSites: {} }),
    chrome.storage.session.get({ siteTunerApplied: {} }),
  ]);
  tunerSites = local.siteTunerSites && typeof local.siteTunerSites === "object" ? local.siteTunerSites : {};
  tunerApplied = session.siteTunerApplied && typeof session.siteTunerApplied === "object" ? session.siteTunerApplied : {};
  let host = null;
  try {
    const u = new URL(tab?.url || "");
    if (u.protocol === "http:" || u.protocol === "https:") host = u.hostname;
  } catch {
    /* no URL available */
  }
  $("tunerStatus").textContent = "";
  if (!tab?.id || !host) {
    tunerTab = null;
    tunerHost = null;
    $("tunerSite").textContent = "no site";
    $("tunerNotice").hidden = false;
    $("tunerControls").hidden = true;
    return;
  }
  tunerTab = tab;
  tunerHost = host;
  $("tunerSite").textContent = host;
  $("tunerNotice").hidden = true;
  $("tunerControls").hidden = false;
  tunerSettings = { ...TUNER_DEFAULTS, ...(tunerSites[host] || {}) };
  tunerRenderControls();
  await tunerApply();
}

$("tunerTheme").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-theme]");
  if (!btn || !tunerHost) return;
  tunerSettings.theme = btn.dataset.theme;
  tunerRenderControls();
  tunerSave();
});
$("tunerFont").addEventListener("input", () => {
  tunerSettings.font = Number($("tunerFont").value);
  $("tunerFontVal").textContent = `${tunerSettings.font}%`;
});
$("tunerFont").addEventListener("change", () => tunerSave());
$("tunerWidth").addEventListener("change", () => {
  tunerSettings.width = $("tunerWidth").value;
  tunerSave();
});
$("tunerHideImages").addEventListener("change", () => {
  tunerSettings.hideImages = $("tunerHideImages").checked;
  tunerSave();
});
$("tunerReset").addEventListener("click", async () => {
  if (!tunerHost) return;
  delete tunerSites[tunerHost];
  await chrome.storage.local.set({ siteTunerSites: tunerSites });
  tunerSettings = { ...TUNER_DEFAULTS };
  tunerRenderControls();
  await tunerApply();
  tunerStatus(`Reset styles for ${tunerHost}.`);
});

// ---------- Wiring ----------

FIELDS.forEach((k) => $(k).addEventListener("change", save));
["geminiKey", "anthropicKey", "compatKey", "deepseekKey", "geminiModel", "compatModel", "compatFallbackModel", "compatBaseUrl"].forEach((k) =>
  $(k).addEventListener("input", save),
);
$("provider").addEventListener("change", showProviderSection);
$("compatBaseUrl").addEventListener("input", syncPreset);
$("compatPreset").addEventListener("change", () => {
  const v = $("compatPreset").value;
  if (v !== "custom") $("compatBaseUrl").value = v;
  else $("compatBaseUrl").focus();
  save();
});
$("loadModels").addEventListener("click", loadGeminiModels);
$("loadCompatModels").addEventListener("click", loadCompatModels);

$("solve").addEventListener("click", async () => {
  if (!(await ensureProviderPermissions())) return;
  await save();
  if (!$(KEY_FIELD[$("provider").value]).value.trim()) return status("Add your API key first.");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith("https://docs.google.com/forms/")) return status("Open a Google Form first.");
  const res = await chrome.runtime.sendMessage({ type: "START_IN_TAB", tabId: tab.id });
  if (res?.started === false) return status("Solver layer is off. Press Alt+Shift+L first.");
  status("Solving… progress appears on the form.");
});

$("clear").addEventListener("click", async () => {
  const res = await sendToTab({ type: "CLEAR_MARKS" });
  if (res?.cleared) status("Cleared.");
});

chrome.storage.local.get("lastStatus").then(({ lastStatus }) => {
  if (lastStatus?.text) {
    const mins = Math.round((Date.now() - lastStatus.at) / 60000);
    status(`Last run (${mins < 1 ? "just now" : `${mins} min ago`}): ${lastStatus.text}`);
  }
});

async function renderLayer() {
  const { layerMode } = await chrome.storage.local.get({ layerMode: "cover" });
  const mode = layerMode === "solver" ? "solver" : "cover";
  const changed = currentLayer !== mode;
  currentLayer = mode;
  $("solverApp").hidden = mode !== "solver";
  $("tunerApp").hidden = mode !== "cover";
  document.title = mode === "solver" ? "Google Forms Solver — Settings" : "SiteTuner — Dark Mode & Page Styles";
  if (mode === "solver" && changed) load();
  if (mode === "cover") initTuner();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if ("showLog" in changes) $("showLog").checked = !!changes.showLog.newValue;
  if ("layerMode" in changes) renderLayer();
});

window.addEventListener(
  "keydown",
  (e) => {
    if (e.code === "KeyL" && e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (!e.repeat) chrome.runtime.sendMessage({ type: "TOGGLE_LAYER" }).catch(() => {});
    }
  },
  true,
);

renderLayer();
