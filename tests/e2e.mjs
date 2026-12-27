// E2E test: loads the unpacked extension in Chromium, serves a mock Google Form,
// fakes the AI API, and checks the hotkey + auto-fill + status cards + retries.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const EXT = process.argv[2];
// Test-only copy: give the harness the host access + auto-injected content script that a real
// user grants through activeTab (action popup / keyboard command). The shipped manifest has neither.
const TEST_EXT = fs.mkdtempSync(path.join(os.tmpdir(), "gfs-ext-"));
fs.cpSync(EXT, TEST_EXT, { recursive: true });
{
  const mfPath = path.join(TEST_EXT, "manifest.json");
  const mf = JSON.parse(fs.readFileSync(mfPath, "utf8"));
  mf.host_permissions = ["https://docs.google.com/forms/*"];
  mf.content_scripts = [{ matches: ["https://docs.google.com/forms/*"], js: ["content.js"], css: ["content.css"], run_at: "document_idle" }];
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));
}
const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);
};

// ---- fake OpenAI-compatible API ----
let apiCalls = 0;
const requests = []; // ids of questions asked in each API call
let omitOnce = new Set([4]); // dropped from the first response to test the follow-up request
const alwaysOmit = new Set(); // ids the fake model never returns

const ALL_ANSWERS = [
  { id: 1, choices: ["Paris"], text: "", grid: [], confidence: "high", explanation: "Capital of France." },
  { id: 2, choices: ["2", "3"], text: "", grid: [], confidence: "high", explanation: "Primes." },
  { id: 3, choices: [], text: "Water", grid: [], confidence: "high", explanation: "H2O." },
  { id: 4, choices: ["Mars"], text: "", grid: [], confidence: "high", explanation: "Red planet." },
  // Models may use U+2011 non-breaking hyphen; the form option uses ASCII "-".
  { id: 5, choices: ["go\u2011live"], text: "", grid: [], confidence: "high", explanation: "Go-live." },
];

const server = http.createServer((req, res) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    apiCalls++;
    let ids = [];
    try {
      const payload = JSON.parse(body);
      const user = payload.messages?.find((m) => m.role === "user")?.content || "";
      ids = [...user.matchAll(/Question id=(\d+)/g)].map((m) => Number(m[1]));
    } catch {}
    requests.push(ids);
    await new Promise((r) => setTimeout(r, 300));
    const omitted = new Set(alwaysOmit);
    if (omitOnce.size) {
      for (const id of omitOnce) omitted.add(id);
      omitOnce.clear();
    }
    const answers = { answers: ALL_ANSWERS.filter((a) => ids.includes(a.id) && !omitted.has(a.id)) };
    res.writeHead(200, { ...cors, "Content-Type": "application/json" });
    res.end(JSON.stringify({ model: "fake", choices: [{ message: { content: JSON.stringify(answers) }, finish_reason: "stop" }] }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

// ---- mock Google Form page (same ARIA structure the content script reads) ----
const opt = (role, v) => `<div role="${role}" data-value="${v}" aria-label="${v}" aria-checked="false" tabindex="0" class="opt">${v}</div>`;
const html = `<!doctype html><html><head><title>Test quiz</title>
<style>.opt{padding:6px;border:1px solid #ccc;margin:4px}[aria-checked=true]{background:#cfc}[role=listitem]{margin:400px 0}</style></head>
<body><div role="heading" aria-level="1">Test quiz</div><form><div role="list">
 <div role="listitem"><div><div><div role="heading">Capital of France?</div></div></div>
   <div role="radiogroup">${["London", "Paris", "Rome"].map((v) => opt("radio", v)).join("")}</div></div>
 <div role="listitem"><div><div><div role="heading">Pick primes</div></div></div>
   <div>${["1", "2", "3", "4"].map((v) => opt("checkbox", v)).join("")}</div></div>
 <div role="listitem"><div><div><div role="heading">What is H2O?</div></div></div><input type="text" id="t1"></div>
 <div role="listitem"><div><div><div role="heading">Red planet?</div></div></div>
   <div role="radiogroup">${["Venus", "Mars"].map((v) => opt("radio", v)).join("")}</div></div>
 <div role="listitem"><div><div><div role="heading">Deployment stage?</div></div></div>
   <div role="radiogroup">${["pilot", "go-live"].map((v) => opt("radio", v)).join("")}</div></div>
</div></form>
<script>
document.addEventListener("click", (e) => {
  const el = e.target.closest("[role=radio],[role=checkbox]"); if (!el) return;
  el.focus();  // real Forms focuses the option, which scrolls the page
  if (el.getAttribute("role") === "radio") {
    el.closest("[role=radiogroup]").querySelectorAll("[role=radio]").forEach(r => r.setAttribute("aria-checked","false"));
    el.setAttribute("aria-checked","true");
  } else el.setAttribute("aria-checked", el.getAttribute("aria-checked") === "true" ? "false" : "true");
});
</script></body></html>`;

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "gfs-"));
const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium", executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: true,
  args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`],
});
await ctx.route("https://docs.google.com/forms/**", (route) =>
  route.fulfill({ status: 200, contentType: "text/html", body: html }),
);

let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
const extId = sw.url().split("/")[2];
await sw.evaluate(
  (base) =>
    chrome.storage.local.set({
      provider: "compat",
      layerMode: "solver",
      compatKey: "test",
      compatBaseUrl: base,
      compatModel: "fake",
      mode: "fill",
    }),
  `http://127.0.0.1:${port}/v1`,
);

const state = (page) =>
  page.evaluate(() => ({
    checked: [...document.querySelectorAll('[aria-checked="true"]')].map((e) => e.dataset.value),
    text: document.getElementById("t1").value,
    scrollY: Math.round(window.scrollY),
    fabVisible: !!document.querySelector(".gfs-fab") && !document.querySelector(".gfs-fab").hidden,
    toastShown: !!document.querySelector(".gfs-toast.gfs-show"),
    notes: document.querySelectorAll(".gfs-note").length,
    outlines: document.querySelectorAll(".gfs-suggested").length,
  }));
const waitAnswered = (page) =>
  page.waitForFunction(() => document.getElementById("t1").value === "Water", null, { timeout: 8000 }).then(() => true, () => false);
const waitDone = (page) =>
  page
    .waitForFunction(
      () => {
        const cards = [...document.querySelectorAll(".q-log > .q-card")];
        return cards.length === 2 && cards[1].querySelector(".q-title")?.textContent === "Did it work?";
      },
      null,
      { timeout: 8000 },
    )
    .then(() => true, () => false);
const readCards = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".q-log > .q-card")].map((c) => ({
      title: (c.querySelector(".q-title")?.innerText || "").trim(),
      selected: [...c.querySelectorAll(".q-opt.q-on .q-label")].map((x) => x.textContent),
      feedback: c.querySelector(".q-fb")?.textContent || "",
    })),
  );
const reset = (page) =>
  page.evaluate(() => {
    document.querySelectorAll("[aria-checked]").forEach((e) => e.setAttribute("aria-checked", "false"));
    document.getElementById("t1").value = "";
  });

const page = await ctx.newPage();
await page.goto("https://docs.google.com/forms/d/e/test/viewform");
await page.waitForTimeout(800);

// 0. Nothing solver-related is added to the page before a solve
const early = await page.evaluate(() => ({
  cards: document.querySelectorAll(".q-card").length,
  log: !!document.querySelector(".q-log, .gfs-log"),
  text: document.body.innerText,
}));
check("nothing is added to the page before solving",
  early.cards === 0 && !early.log && !/solver/i.test(early.text), JSON.stringify(early));

// 1. Hotkey with nothing focused. First API response drops question 4,
//    so the background must ask again for just that question.
await page.evaluate(() => window.scrollTo(0, 300));
const callsBeforeFirst = apiCalls;
const reqBeforeFirst = requests.length;
await page.keyboard.press("Alt+Shift+KeyS");
let ok = await waitAnswered(page);
ok = (await waitDone(page)) && ok;
await page.waitForTimeout(200);
let s = await state(page);
check("hotkey (page focused) answers the form", ok && s.checked.join() === "Paris,2,3,Mars,go-live", s.checked.join());
check("non-breaking hyphen in an answer matches the ASCII hyphen option", s.checked.includes("go-live"), s.checked.join());
check("page did not scroll while filling", s.scrollY === 300, `scrollY=${s.scrollY}`);
check("no Solve button on page", !s.fabVisible);
check("no status message / notes / outlines on page", !s.toastShown && s.notes === 0 && s.outlines === 0);

const firstRequests = requests.slice(reqBeforeFirst);
check("missing answers are requested again (only the missing id)",
  apiCalls - callsBeforeFirst === 2 &&
  JSON.stringify(firstRequests[0]) === "[1,2,3,4,5]" &&
  JSON.stringify(firstRequests[1]) === "[4]",
  JSON.stringify(firstRequests));

// 1b. Status cards sit right after the last question
const atEnd = await page.evaluate(() => {
  const log = document.querySelector(".q-log");
  return !!log && log.previousElementSibling?.matches('[role="list"]');
});
check("status sits right after the last question", atEnd);
let cards = await readCards(page);
const card = (title) => cards.find((c) => c.title === title);
check("only two status cards are shown", cards.length === 2, JSON.stringify(cards.map((c) => c.title)));
check("start status: Did it start? Yes", card("Did it start?")?.selected.join() === "Yes");
check("result status: Did it work? Yes", card("Did it work?")?.selected.join() === "Yes" && !card("Did it work?")?.feedback);
const logText = await page.evaluate(() => document.querySelector(".q-log")?.innerText || "");
check("status cards show no provider, model, time or counts",
  !/Groq|Gemini|Claude|Which model|Which provider|How long|How many|How was|fake|solver|confidence|activity/i.test(logText),
  logText.replace(/\n/g, " | "));

// 1c. Alt+Shift+H hides/shows the status cards without deleting or re-solving them
const logBefore = await page.evaluate(() => {
  const log = document.querySelector(".q-log");
  return {
    html: log?.innerHTML,
    cards: log?.querySelectorAll(":scope > .q-card").length || 0,
  };
});
const callsBeforeLogToggle = apiCalls;
await page.keyboard.press("Alt+Shift+KeyH");
await page
  .waitForFunction(() => document.querySelector(".q-log")?.classList.contains("q-log-hidden"), null, { timeout: 4000 })
  .catch(() => {});
const hiddenLog = await page.evaluate(() => {
  const log = document.querySelector(".q-log");
  return {
    exists: !!log,
    hidden: !!log?.classList.contains("q-log-hidden"),
    display: log ? getComputedStyle(log).display : null,
    cards: log?.querySelectorAll(":scope > .q-card").length || 0,
    html: log?.innerHTML,
  };
});
check("Alt+Shift+H hides the status cards without removing them",
  hiddenLog.exists && hiddenLog.hidden && hiddenLog.display === "none" &&
  hiddenLog.cards === 2 && hiddenLog.html === logBefore.html,
  JSON.stringify({ exists: hiddenLog.exists, hidden: hiddenLog.hidden, display: hiddenLog.display, cards: hiddenLog.cards }));
check("hiding status cards makes no API call", apiCalls === callsBeforeLogToggle, `calls=${apiCalls - callsBeforeLogToggle}`);

await page.waitForTimeout(500); // background debounce window
await page.keyboard.press("Alt+Shift+KeyH");
await page
  .waitForFunction(() => {
    const log = document.querySelector(".q-log");
    return !!log && !log.classList.contains("q-log-hidden");
  }, null, { timeout: 4000 })
  .catch(() => {});
const shownLog = await page.evaluate(() => {
  const log = document.querySelector(".q-log");
  return {
    exists: !!log,
    hidden: !!log?.classList.contains("q-log-hidden"),
    display: log ? getComputedStyle(log).display : null,
    cards: log?.querySelectorAll(":scope > .q-card").length || 0,
    html: log?.innerHTML,
  };
});
check("Alt+Shift+H shows the same status cards again without re-solving",
  shownLog.exists && !shownLog.hidden && shownLog.display !== "none" &&
  shownLog.cards === 2 && shownLog.html === logBefore.html && apiCalls === callsBeforeLogToggle,
  JSON.stringify({ exists: shownLog.exists, hidden: shownLog.hidden, display: shownLog.display, cards: shownLog.cards }));

// 2. Hotkey while typing in a text field
await reset(page);
const callsBeforeSecond = apiCalls;
await page.focus("#t1");
await page.keyboard.press("Alt+Shift+KeyS");
ok = await waitAnswered(page);
ok = (await waitDone(page)) && ok;
await page.waitForTimeout(300);
s = await state(page);
check("hotkey while a text field is focused", ok && s.checked.length === 5, s.checked.join());
check("all answers present in one request when nothing is missing", apiCalls - callsBeforeSecond === 1, `calls=${apiCalls - callsBeforeSecond}`);
check("re-solving keeps a single status block without duplicates",
  (await page.evaluate(() => document.querySelectorAll(".q-log").length)) === 1 &&
  (await readCards(page)).length === 2);

await page.waitForTimeout(600);
// 3. Holding the key / pressing twice quickly only runs once
await reset(page);
const before = apiCalls;
await page.keyboard.down("Alt");
await page.keyboard.down("Shift");
await page.keyboard.press("KeyS");
await page.keyboard.press("KeyS");
await page.keyboard.up("Shift");
await page.keyboard.up("Alt");
ok = await waitAnswered(page);
ok = (await waitDone(page)) && ok;
await page.waitForTimeout(400);
check("double press runs a single solve", ok && apiCalls - before === 1, `api calls=${apiCalls - before}`);
cards = await readCards(page);
check("second press does not add extra cards", cards.length === 2, JSON.stringify(cards.map((c) => c.title)));

// 4. Last run status is stored for the settings page
const lastStatus = await sw.evaluate(async () => (await chrome.storage.local.get("lastStatus")).lastStatus);
check("last run status is saved", /Answered 5 of 5/.test(lastStatus?.text || ""), `text="${lastStatus?.text}"`);

// 5. Tab whose content script is missing (e.g. opened before the extension was reloaded):
//    starting from the popup / Chrome shortcut injects it and solves.
const popup = await ctx.newPage();
await popup.goto(`chrome-extension://${extId}/popup.html`);
const p2 = await ctx.newPage();
await p2.goto("https://docs.google.com/forms/d/e/test2/viewform");
await p2.waitForTimeout(500);
await popup.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ url: "https://docs.google.com/forms/d/e/test2/*" });
  await chrome.runtime.sendMessage({ type: "START_IN_TAB", tabId: tab.id });
});
ok = await waitAnswered(p2);
ok = (await waitDone(p2)) && ok;
check("start from popup/shortcut path works", ok);
cards = await readCards(p2);
check("popup start shows started Yes and worked Yes",
  cards.length === 2 &&
  cards[0].title === "Did it start?" && cards[0].selected.join() === "Yes" &&
  cards[1].title === "Did it work?" && cards[1].selected.join() === "Yes",
  JSON.stringify(cards));

if (process.env.SHOT) {
  await p2.waitForTimeout(300);
  await p2.locator(".q-log").scrollIntoViewIfNeeded();
  await p2.locator(".q-log").screenshot({ path: process.env.SHOT });
}

// 6. A question the model never returns is reported as "Did it work? No"
await reset(page);
alwaysOmit.add(2);
const reqBeforeMissing = requests.length;
await page.keyboard.press("Alt+Shift+KeyS");
ok = await waitAnswered(page);
const shownNo = await page
  .waitForFunction(() => !!document.querySelector(".q-log .q-fb"), null, { timeout: 8000 })
  .then(() => true, () => false);
await page.waitForTimeout(200);
cards = await readCards(page);
check("permanently missing answer is retried, then reported as No",
  ok && shownNo && cards.length === 2 &&
  cards[1].title === "Did it work?" && cards[1].selected.join() === "No" &&
  /1 question was left unanswered/.test(cards[1].feedback),
  JSON.stringify(cards));
check("retries ask only for the unanswered id",
  JSON.stringify(requests.slice(reqBeforeMissing)) === "[[1,2,3,4,5],[2],[2]]",
  JSON.stringify(requests.slice(reqBeforeMissing)));
check("unanswered question is left blank in the form",
  await page.evaluate(() => [...document.querySelectorAll('[aria-checked="true"]')].map((e) => e.dataset.value).join() === "Paris,Mars,go-live"));
alwaysOmit.clear();

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
server.close();
process.exit(results.every(Boolean) ? 0 : 1);
