const DEFAULTS = {
  provider: "compat",
  mode: "fill",
  showNotes: false,
  showButton: false,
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
};
const FIELDS = Object.keys(DEFAULTS);
const KEY_FIELD = { gemini: "geminiKey", claude: "anthropicKey", compat: "compatKey" };
const BUILT_IN_HOSTS = ["openrouter.ai", "api.groq.com"];
const $ = (id) => document.getElementById(id);
const status = (t) => ($("status").textContent = t);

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

/** Custom OpenAI-compatible hosts need a runtime permission grant (must run in a click handler). */
async function ensureCompatPermission() {
  if ($("provider").value !== "compat") return true;
  let origin;
  try {
    const u = new URL($("compatBaseUrl").value.trim());
    if (u.protocol !== "https:") throw new Error();
    if (BUILT_IN_HOSTS.includes(u.hostname)) return true;
    origin = `${u.origin}/*`;
  } catch {
    status("Enter a valid https:// base URL.");
    return false;
  }
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) status("Permission to reach that API was denied.");
  return granted;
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

FIELDS.forEach((k) => $(k).addEventListener("change", save));
["geminiKey", "anthropicKey", "compatKey", "geminiModel", "compatModel", "compatFallbackModel", "compatBaseUrl"].forEach((k) =>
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

async function loadCompatModels() {
  const key = $("compatKey").value.trim();
  if (!key) return status("Paste your API key first.");
  if (!(await ensureCompatPermission())) return;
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

$("solve").addEventListener("click", async () => {
  if (!(await ensureCompatPermission())) return;
  await save();
  if (!$(KEY_FIELD[$("provider").value]).value.trim()) return status("Add your API key first.");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith("https://docs.google.com/forms/")) return status("Open a Google Form first.");
  await chrome.runtime.sendMessage({ type: "START_IN_TAB", tabId: tab.id });
  status("Solving… the icon shows ✓ when done.");
  setTimeout(() => window.close(), 700);
});

$("clear").addEventListener("click", async () => {
  const res = await sendToTab({ type: "CLEAR_MARKS" });
  if (res?.cleared) status("Cleared.");
});

load();
chrome.storage.local.get("lastStatus").then(({ lastStatus }) => {
  if (lastStatus?.text) {
    const mins = Math.round((Date.now() - lastStatus.at) / 60000);
    status(`Last run (${mins < 1 ? "just now" : `${mins} min ago`}): ${lastStatus.text}`);
  }
});
