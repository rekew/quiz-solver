// Layer test: SiteTuner cover identity, hotkey layer switch without touching the page,
// extension UI switch, and the SiteTuner styles themselves.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const EXT = process.argv[2] || "extension";
const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);
};
const CHROME_PATH = process.env.CHROMIUM_PATH || undefined;

const html = `<!doctype html><html><head><title>Test form</title></head>
<body><div role="heading" aria-level="1">Test form</div><form><div role="list">
 <div role="listitem"><div><div><div role="heading">Capital of France?</div></div></div>
   <div role="radiogroup"><div role="radio" data-value="Paris" aria-label="Paris" aria-checked="false">Paris</div></div></div>
</div></form></body></html>`;

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "gfs-layer-"));
const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  executablePath: CHROME_PATH,
  headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
await ctx.route("https://docs.google.com/forms/**", (route) =>
  route.fulfill({ status: 200, contentType: "text/html", body: html }),
);
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
const extId = sw.url().split("/")[2];

const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
check("manifest name is SiteTuner", /^SiteTuner/.test(manifest.name), manifest.name);
check("description is about page styles", /Dark mode|styles/i.test(manifest.description || ""), manifest.description);
check("toolbar icon + popup declared", manifest.action?.default_popup === "popup.html" && !!manifest.action?.default_icon);
check("no static content scripts", !manifest.content_scripts);
check("no host permissions at all", !manifest.host_permissions);
check("only storage/activeTab/scripting permissions",
  JSON.stringify(manifest.permissions) === '["storage","activeTab","scripting"]', JSON.stringify(manifest.permissions));
check("optional host permissions for AI providers", (manifest.optional_host_permissions || []).includes("https://*/*"));
check("toggle-layer command registered", !!manifest.commands?.["toggle-layer"]);
check("solve-form command registered", !!manifest.commands?.["solve-form"]);
check("toggle-log command registered with Alt+Shift+H",
  manifest.commands?.["toggle-log"]?.suggested_key?.default === "Alt+Shift+H",
  JSON.stringify(manifest.commands?.["toggle-log"]));
check("options UI declared", manifest.options_ui?.page === "popup.html");

const page = await ctx.newPage();
await page.goto("https://docs.google.com/forms/d/e/layer/viewform");
await page.waitForTimeout(600);
const baselineHtml = await page.evaluate(() => document.body.innerHTML);
const baselineState = await page.evaluate(() => ({
  gfs: document.querySelectorAll(".gfs-fab,.gfs-toast,.gfs-log,.gfs-note,.q-card,.fp-pill,.fp-panel").length,
  text: document.body.innerText,
}));
check("cover layer leaves the form page completely untouched", baselineState.gfs === 0 && !/SiteTuner|solver/i.test(baselineState.text),
  JSON.stringify(baselineState));

// Extension UI page (same popup.html as the toolbar popup).
const ui = await ctx.newPage();
await ui.goto(`chrome-extension://${extId}/popup.html`);
await ui.waitForTimeout(400);
let uiState = await ui.evaluate(() => ({
  tunerHidden: document.getElementById("tunerApp").hidden,
  solverHidden: document.getElementById("solverApp").hidden,
  title: document.title,
  text: document.body.innerText,
  noticeHidden: document.getElementById("tunerNotice").hidden,
}));
check("extension UI starts in SiteTuner cover mode",
  !uiState.tunerHidden && uiState.solverHidden && /^SiteTuner/.test(uiState.title) &&
  /SiteTuner/.test(uiState.text) && !/Google Forms Solver/.test(uiState.text),
  uiState.title);
check("SiteTuner shows its placeholder on non-web pages", !uiState.noticeHidden);

const tabIds = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.id));

// Cover mode: START_IN_TAB must be refused.
const coverStart = await ui.evaluate(async (tabId) => chrome.runtime.sendMessage({ type: "START_IN_TAB", tabId }), tabIds[0]);
check("cover layer refuses START_IN_TAB", coverStart?.started === false, JSON.stringify(coverStart));

// Toggle layer through the same path the hotkey command uses.
await ui.evaluate(() => chrome.runtime.sendMessage({ type: "TOGGLE_LAYER" }));
await ui.waitForTimeout(400);
const mode1 = await sw.evaluate(async () => (await chrome.storage.local.get("layerMode")).layerMode);
uiState = await ui.evaluate(() => ({
  tunerHidden: document.getElementById("tunerApp").hidden,
  solverHidden: document.getElementById("solverApp").hidden,
  title: document.title,
  text: document.body.innerText,
}));
const htmlAfterToggle = await page.evaluate(() => document.body.innerHTML);
const injected = await page.evaluate(() => document.querySelectorAll(".gfs-fab,.gfs-toast,.gfs-log,.q-card,.fp-pill,.fp-panel").length);
check("layer toggle switches storage to solver", mode1 === "solver", `layer=${mode1}`);
check("extension settings UI switches to solver live",
  uiState.tunerHidden && !uiState.solverHidden && /Solver/.test(uiState.title) && /AI provider/.test(uiState.text),
  uiState.title);
check("layer toggle does not touch or inject anything into the page",
  htmlAfterToggle === baselineHtml && injected === 0, `injected=${injected}`);

// Toggle back to cover.
await ui.waitForTimeout(500); // background debounce window
await ui.evaluate(() => chrome.runtime.sendMessage({ type: "TOGGLE_LAYER" }));
await ui.waitForTimeout(400);
const mode2 = await sw.evaluate(async () => (await chrome.storage.local.get("layerMode")).layerMode);
uiState = await ui.evaluate(() => ({
  tunerHidden: document.getElementById("tunerApp").hidden,
  solverHidden: document.getElementById("solverApp").hidden,
  title: document.title,
  text: document.body.innerText,
}));
const htmlAfterBack = await page.evaluate(() => document.body.innerHTML);
check("layer toggle switches back to cover UI",
  mode2 === "cover" && !uiState.tunerHidden && uiState.solverHidden && /^SiteTuner/.test(uiState.title),
  `layer=${mode2} title=${uiState.title}`);
check("page is still untouched after toggling back", htmlAfterBack === baselineHtml);

// Alt+Shift+S in cover must be ignored.
const statusBefore = await sw.evaluate(() => chrome.storage.local.get("lastStatus"));
await page.bringToFront();
await page.keyboard.press("Alt+Shift+KeyS");
await page.waitForTimeout(500);
const coverAfterS = await page.evaluate(() => ({
  html: document.body.innerHTML,
  solverNodes: document.querySelectorAll(".gfs-fab,.gfs-toast,.q-log").length,
}));
const statusAfter = await sw.evaluate(() => chrome.storage.local.get("lastStatus"));
check("Alt+Shift+S in cover does nothing on the page",
  coverAfterS.html === baselineHtml && coverAfterS.solverNodes === 0 &&
  JSON.stringify(statusBefore) === JSON.stringify(statusAfter));

// Alt+Shift+H in cover must not toggle the solver log setting.
const showLogBefore = await sw.evaluate(async () => (await chrome.storage.local.get({ showLog: true })).showLog);
await page.waitForTimeout(500);
await page.keyboard.press("Alt+Shift+KeyH");
await page.waitForTimeout(500);
const showLogAfter = await sw.evaluate(async () => (await chrome.storage.local.get({ showLog: true })).showLog);
check("Alt+Shift+H in cover does not toggle the log setting",
  showLogBefore === showLogAfter, `${showLogBefore} -> ${showLogAfter}`);

// ---- SiteTuner functionality on a copy with a host permission (what activeTab grants in real use) ----
const TUNER_EXT = fs.mkdtempSync(path.join(os.tmpdir(), "site-tuner-ext-"));
fs.cpSync(EXT, TUNER_EXT, { recursive: true });
{
  const mfPath = path.join(TUNER_EXT, "manifest.json");
  const mf = JSON.parse(fs.readFileSync(mfPath, "utf8"));
  mf.host_permissions = ["https://example.com/*"];
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));
}
const tunerCtx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "site-tuner-")), {
  channel: "chromium",
  executablePath: CHROME_PATH,
  headless: true,
  args: [`--disable-extensions-except=${TUNER_EXT}`, `--load-extension=${TUNER_EXT}`],
});
await tunerCtx.route("https://example.com/**", (route) =>
  route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><h1>Example</h1><p>Text</p></body></html>" }),
);
let [tsw] = tunerCtx.serviceWorkers();
if (!tsw) tsw = await tunerCtx.waitForEvent("serviceworker");
const tExtId = tsw.url().split("/")[2];
const site = await tunerCtx.newPage();
await site.goto("https://example.com/page");
await site.waitForTimeout(300);
const tunerUi = await tunerCtx.newPage();
await tunerUi.goto(`chrome-extension://${tExtId}/popup.html`);
await tunerUi.waitForTimeout(400);
const siteTabId = await tunerUi.evaluate(async () => {
  const tabs = await chrome.tabs.query({ url: "https://example.com/*" });
  return tabs[0]?.id;
});
await tunerUi.evaluate(async (id) => {
  await chrome.tabs.update(id, { active: true });
  await initTuner();
}, siteTabId);
await tunerUi.waitForTimeout(400);
const tunerControls = await tunerUi.evaluate(() => ({
  site: document.getElementById("tunerSite").textContent,
  controlsHidden: document.getElementById("tunerControls").hidden,
  noticeHidden: document.getElementById("tunerNotice").hidden,
}));
check("SiteTuner detects the active site and shows controls",
  tunerControls.site === "example.com" && !tunerControls.controlsHidden && tunerControls.noticeHidden,
  JSON.stringify(tunerControls));
await tunerUi.evaluate(() => document.querySelector('#tunerTheme button[data-theme="dark"]').click());
await tunerUi.waitForTimeout(400);
const dark = await site.evaluate(() => ({
  filter: getComputedStyle(document.documentElement).filter,
  htmlFilter: document.documentElement.style.filter,
  computed: getComputedStyle(document.documentElement).filter,
}));
const savedSite = await tsw.evaluate(async () => (await chrome.storage.local.get("siteTunerSites")).siteTunerSites);
check("SiteTuner dark mode inserts CSS into the page", /invert/.test(dark.computed || dark.filter), JSON.stringify(dark));
check("SiteTuner remembers the setting per site", savedSite?.["example.com"]?.theme === "dark", JSON.stringify(savedSite));
await tunerUi.evaluate(() => document.getElementById("tunerReset").click());
await tunerUi.waitForTimeout(400);
const resetFilter = await site.evaluate(() => getComputedStyle(document.documentElement).filter);
check("SiteTuner reset removes the injected styles", !/invert/.test(resetFilter), resetFilter);
await tunerCtx.close();

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
process.exit(results.every(Boolean) ? 0 : 1);
