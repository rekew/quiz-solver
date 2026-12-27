// Service worker: receives extracted questions from the content script,
// asks the selected AI provider for answers, and returns structured results.
//
// Providers:
//   compat  – Groq (default, free tier) or any OpenAI-compatible API (OpenRouter, …)
//   gemini  – Google Gemini API (has a free tier, key from aistudio.google.com)
//   claude  – Anthropic Claude API (paid)
//   deepseek – DeepSeek API (paid, cheap; key from platform.deepseek.com)
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import * as z from "zod/v4";

export const DEFAULT_SETTINGS = {
  provider: "compat",
  mode: "fill", // "fill" = select/type answers automatically, "highlight" = only show suggestions
  showNotes: false, // show the small answer/explanation note under each question
  showLog: true, // activity rendered as extra answered questions after the last question
  showToasts: false, // on-page status messages (status is always shown on the extension icon)
  includeImages: true,

  geminiKey: "",
  geminiModel: "gemini-flash-latest",
  geminiAutoFallback: true, // on free-tier 429, retry once with the Flash-Lite model

  anthropicKey: "",
  claudeModel: "claude-opus-5-5",
  effort: "high",

  compatKey: "",
  compatBaseUrl: "https://api.groq.com/openai/v1",
  compatModel: "openai/gpt-oss-120b",
  compatFallbackModel: "openai/gpt-oss-20b", // used on 429; Groq limits are per model

  deepseekKey: "",
  deepseekModel: "deepseek-chat", // or "deepseek-reasoner" (thinking mode, slower)
};

const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

const GEMINI_FALLBACK_MODEL = "gemini-flash-lite-latest";
const CLAUDE_FALLBACK_MODELS = new Set(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"]);

// ---------- Answer schema ----------

// Strict schema for Claude structured outputs (every field required).
const StrictAnswerSchema = z.object({
  answers: z.array(
    z.object({
      id: z.number().describe("The question id exactly as given"),
      choices: z
        .array(z.string())
        .describe("For radio/checkbox/dropdown/scale: exact option text(s) to select. Empty otherwise."),
      text: z.string().describe("For short/paragraph questions: the answer text. Empty otherwise."),
      grid: z
        .array(z.object({ row: z.string(), choices: z.array(z.string()) }))
        .describe("For grid questions: one entry per row with the exact column text(s). Empty otherwise."),
      confidence: z.enum(["high", "medium", "low"]),
      explanation: z.string().describe("One or two short sentences explaining the answer."),
    }),
  ),
});

// Lenient schema for providers whose JSON output we parse ourselves.
const LenientAnswerSchema = z.object({
  answers: z.array(
    z.object({
      id: z.coerce.number(),
      choices: z.array(z.coerce.string()).catch([]).default([]),
      text: z.coerce.string().catch("").default(""),
      grid: z
        .array(z.object({ row: z.coerce.string(), choices: z.array(z.coerce.string()).catch([]) }))
        .catch([])
        .default([]),
      confidence: z.enum(["high", "medium", "low"]).catch("medium").default("medium"),
      explanation: z.coerce.string().catch("").default(""),
    }),
  ),
});

const JSON_SHAPE = `Reply with ONLY a JSON object of this shape (no markdown, no extra text):
{"answers":[{"id":1,"choices":["exact option text"],"text":"","grid":[{"row":"row text","choices":["column text"]}],"confidence":"high|medium|low","explanation":"short reason"}]}
Use empty arrays/strings for fields that don't apply to a question.`;

const SYSTEM_PROMPT = `You answer questions from a Google Form (usually a quiz or test).
For each question you receive its id, type, title, optional description and the available options.
Rules:
- Return exactly one entry per question id.
- For "radio", "dropdown" and "scale" pick exactly one option and copy its text verbatim into "choices".
- For "checkbox" pick every correct option (verbatim) into "choices".
- For "grid_radio" give one column per row; for "grid_checkbox" give all fitting columns per row. Copy row and column text verbatim.
- For "short" give a concise answer; for "paragraph" give a complete but focused answer, in the language of the question.
- If a question asks for personal information (name, email, student id, etc.), leave choices/text empty and say so in the explanation.
- If an "Other" option exists, only use it when none of the listed options fit.
- Be accurate. State lower confidence when unsure instead of guessing silently.`;

// ---------- Prompt building ----------

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

function describeQuestion(q) {
  const lines = [`### Question id=${q.id} type=${q.type}${q.required ? " (required)" : ""}`, `Title: ${q.title}`];
  if (q.description) lines.push(`Description: ${q.description}`);
  if (q.options?.length) lines.push("Options:", ...q.options.map((o) => `- ${o}`));
  if (q.rows?.length) lines.push("Rows:", ...q.rows.map((r) => `- ${r}`));
  if (q.columns?.length) lines.push("Columns:", ...q.columns.map((c) => `- ${c}`));
  return lines.join("\n");
}

function formHeader(form) {
  const header = [`Form title: ${form.title || "(untitled)"}`];
  if (form.description) header.push(`Form description: ${form.description}`);
  return header.join("\n");
}

/** Returns [{type:"text", text} | {type:"image", url, questionId}] in order. */
function buildParts(form, questions, includeImages) {
  const parts = [{ type: "text", text: formHeader(form) }];
  for (const q of questions) {
    parts.push({ type: "text", text: describeQuestion(q) });
    if (includeImages) for (const url of (q.images || []).slice(0, 3)) parts.push({ type: "image", url });
  }
  parts.push({ type: "text", text: "Answer every question above." });
  return parts;
}

function extractJson(text) {
  const cleaned = (text || "").replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error("The AI did not return valid JSON. Try again or switch models.");
  }
}

function parseLenient(text) {
  const result = LenientAnswerSchema.safeParse(extractJson(text));
  if (!result.success) throw new Error("The AI returned answers in an unexpected format. Try again.");
  return result.data.answers;
}

class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// ---------- Gemini (free tier) ----------

async function imageToInline(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`image ${res.status}`);
  const blob = await res.blob();
  if (blob.size > 4_000_000) throw new Error("image too large");
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { inlineData: { mimeType: blob.type || "image/jpeg", data: btoa(bin) } };
}

async function callGemini(settings, parts, model) {
  if (!settings.geminiKey) throw new Error("No Gemini API key set. Get a free one at aistudio.google.com/apikey.");

  const geminiParts = [];
  for (const p of parts) {
    if (p.type === "text") geminiParts.push({ text: p.text });
    else {
      try {
        geminiParts.push(await imageToInline(p.url));
      } catch {
        /* skip images we can't download */
      }
    }
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": settings.geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: `${SYSTEM_PROMPT}\n\n${JSON_SHAPE}` }] },
        contents: [{ role: "user", parts: geminiParts }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(data?.error?.message || `Gemini error ${res.status}`, res.status);

  const cand = data.candidates?.[0];
  if (!cand) throw new Error(`Gemini returned no answer${data.promptFeedback?.blockReason ? ` (blocked: ${data.promptFeedback.blockReason})` : ""}.`);
  const text = (cand.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
  if (!text && cand.finishReason) throw new Error(`Gemini stopped early (${cand.finishReason}).`);
  return parseLenient(text);
}

async function solveGemini(settings, parts, progress) {
  try {
    return { answers: await callGemini(settings, parts, settings.geminiModel), model: settings.geminiModel };
  } catch (err) {
    const canFallback =
      settings.geminiAutoFallback && err.status === 429 && settings.geminiModel !== GEMINI_FALLBACK_MODEL;
    if (!canFallback) throw err;
    progress(`${settings.geminiModel} hit its free limit — retrying with ${GEMINI_FALLBACK_MODEL}…`, "warn");
    return {
      answers: await callGemini(settings, parts, GEMINI_FALLBACK_MODEL),
      model: GEMINI_FALLBACK_MODEL,
      note: `${settings.geminiModel} hit its free limit; used ${GEMINI_FALLBACK_MODEL}.`,
    };
  }
}

// ---------- Claude ----------

async function solveClaude(settings, parts, progress) {
  if (!settings.anthropicKey) throw new Error("No Anthropic API key set. Open the extension popup and add one.");
  const client = new Anthropic({ apiKey: settings.anthropicKey, dangerouslyAllowBrowser: true });

  const toContent = (withImages) =>
    parts
      .filter((p) => withImages || p.type === "text")
      .map((p) => (p.type === "text" ? { type: "text", text: p.text } : { type: "image", source: { type: "url", url: p.url } }));

  const request = (withImages) =>
    client.beta.messages.parse({
      model: settings.claudeModel,
      max_tokens: 16000,
      // Server-side refusal fallback; Haiku has no server-side fallback, so skip it there.
      ...(CLAUDE_FALLBACK_MODELS.has(settings.claudeModel)
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }
        : {}),
      output_config: { effort: settings.effort, format: betaZodOutputFormat(StrictAnswerSchema) },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: toContent(withImages) }],
    });

  const hasImages = parts.some((p) => p.type === "image");
  let response;
  try {
    response = await request(hasImages);
  } catch (err) {
    // Images on Google Forms are sometimes not publicly fetchable — retry without them.
    if (hasImages && err instanceof Anthropic.BadRequestError && /image|url/i.test(err.message)) {
      progress("Claude couldn't load the question images — retrying without them…", "warn");
      response = await request(false);
    } else {
      throw err;
    }
  }

  if (response.stop_reason === "refusal") {
    throw new Error(`Claude declined to answer${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : "."}`);
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("The response was cut off (too many questions). Try solving fewer questions at once.");
  }
  if (!response.parsed_output) throw new Error("Could not parse Claude's response.");
  return { answers: response.parsed_output.answers, model: response.model };
}

// ---------- OpenAI-compatible (OpenRouter, Groq, …) ----------

function jsonModeOptions(base, model) {
  // Groq supports JSON mode; other providers may not, so only send it where known to work.
  // Long forms (25+ questions) need room for all answers plus reasoning tokens.
  if (/api\.groq\.com/.test(base)) return { response_format: { type: "json_object" }, max_completion_tokens: 16384 };
  if (base === DEEPSEEK_BASE_URL) {
    // deepseek-chat defaults to 4K output tokens (max 8K); the reasoner's default (32K) is plenty.
    return /reasoner/.test(model) ? {} : { response_format: { type: "json_object" }, max_tokens: 8192 };
  }
  return {};
}

async function callCompat({ baseUrl, key }, userText, model) {
  const base = baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: `${SYSTEM_PROMPT}\n\n${JSON_SHAPE}` },
        { role: "user", content: userText },
      ],
      ...jsonModeOptions(base, model),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(data?.error?.message || `API error ${res.status}`, res.status);
  const choice = data.choices?.[0];
  const text = choice?.message?.content;
  if (!text) {
    throw new Error(
      choice?.finish_reason === "length"
        ? "The answer was cut off. Try a page with fewer questions."
        : "The provider returned an empty answer.",
    );
  }
  return { answers: parseLenient(text), model: data.model || model };
}

async function solveCompat(settings, parts, progress) {
  if (!settings.compatKey) throw new Error("No API key set. Get a free Groq key at console.groq.com/keys.");
  if (!settings.compatModel) throw new Error("Set a model name in settings (click “Load models”).");
  const userText = textOnly(parts);
  const endpoint = { baseUrl: settings.compatBaseUrl, key: settings.compatKey };
  try {
    return await callCompat(endpoint, userText, settings.compatModel);
  } catch (err) {
    const fb = settings.compatFallbackModel;
    if (err.status !== 429 || !fb || fb === settings.compatModel) throw err;
    progress(`${settings.compatModel} hit its rate limit — retrying with ${fb}…`, "warn");
    const result = await callCompat(endpoint, userText, fb);
    return { ...result, note: `${settings.compatModel} hit its limit; used ${fb}.` };
  }
}

const textOnly = (parts) => parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n");

// ---------- DeepSeek (OpenAI-compatible, text only) ----------

async function solveDeepSeek(settings, parts) {
  if (!settings.deepseekKey) throw new Error("No DeepSeek API key set. Get one at platform.deepseek.com/api_keys.");
  const model = settings.deepseekModel || DEFAULT_SETTINGS.deepseekModel;
  return callCompat({ baseUrl: DEEPSEEK_BASE_URL, key: settings.deepseekKey }, textOnly(parts), model);
}

// ---------- Entry ----------

async function solve({ form, questions }, progress = () => {}) {
  const settings = await getSettings();
  if (!questions?.length) throw new Error("No questions found on this page.");

  const ask = (subset) => {
    const parts = buildParts(form, subset, settings.includeImages);
    if (settings.provider === "claude") return solveClaude(settings, parts, progress);
    if (settings.provider === "compat") return solveCompat(settings, parts, progress);
    if (settings.provider === "deepseek") return solveDeepSeek(settings, parts);
    return solveGemini(settings, parts, progress);
  };

  const first = await ask(questions);
  const answers = new Map(first.answers.map((a) => [a.id, a]));
  let model = first.model;
  let note = first.note;

  // Models can stop early on long forms and return only part of the answers
  // (e.g. a truncated JSON array). Ask again for just the missing questions and merge.
  for (let attempt = 0; attempt < 2; attempt++) {
    const missing = questions.filter((q) => !answers.has(q.id));
    if (!missing.length) break;
    let follow;
    try {
      follow = await ask(missing);
    } catch {
      break;
    }
    model = follow.model || model;
    note = follow.note || note;
    for (const a of follow.answers) if (!answers.has(a.id)) answers.set(a.id, a);
  }

  const ordered = questions.map((q) => answers.get(q.id)).filter(Boolean);
  return { answers: ordered, model, note, mode: settings.mode, showNotes: settings.showNotes };
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "Invalid Anthropic API key. Check it in extension settings.";
  if (err instanceof Anthropic.PermissionDeniedError) return "This API key does not have access to the selected model.";
  if (err instanceof Anthropic.NotFoundError) return "Model not found. Pick another model in settings.";
  if (err instanceof Anthropic.RateLimitError) return "Rate limited by the Anthropic API. Wait a moment and try again.";
  if (err instanceof Anthropic.APIConnectionError) return "Could not reach the Anthropic API. Check your connection.";
  if (err instanceof Anthropic.APIError) return `Anthropic API error (${err.status ?? "?"}): ${err.message}`;
  if (err instanceof ProviderError) {
    if (err.status === 402) return "DeepSeek account balance is empty. Top up at platform.deepseek.com.";
    if (err.status === 429) return "Free limit reached for now. Wait a minute, or pick another model in settings.";
    if (err.status === 400 && /api key/i.test(err.message)) return "Invalid API key. Check it in extension settings.";
    if (err.status === 401 || err.status === 403) return "Invalid API key or no access. Check it in settings.";
    if (err.status === 404) return "Model not found. Click “Load models” in settings and pick one.";
    return err.message;
  }
  return err?.message || String(err);
}

// ---------- Layer mode ----------

const LAYER = { COVER: "cover", SOLVER: "solver" };

async function getLayerMode() {
  const { layerMode } = await chrome.storage.local.get({ layerMode: LAYER.COVER });
  return layerMode === LAYER.SOLVER ? LAYER.SOLVER : LAYER.COVER;
}

let lastToggleAt = 0;
async function toggleLayer() {
  const now = Date.now();
  // The popup key fallback and the chrome.commands listener can both fire for one press.
  if (now - lastToggleAt < 450) return getLayerMode();
  lastToggleAt = now;
  const next = (await getLayerMode()) === LAYER.SOLVER ? LAYER.COVER : LAYER.SOLVER;
  // Only the extension UI reacts (popup/options listen to storage). No tab is touched.
  await chrome.storage.local.set({ layerMode: next });
  return next;
}

let lastLogToggleAt = 0;
async function toggleLog(tab) {
  const now = Date.now();
  // The in-page key fallback and the chrome.commands listener can both fire for one press.
  if (now - lastLogToggleAt < 450) return null;
  lastLogToggleAt = now;
  if ((await getLayerMode()) !== LAYER.SOLVER) return null;
  const target = tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (!target?.url?.startsWith("https://docs.google.com/forms/")) return null;
  const { showLog } = await chrome.storage.local.get({ showLog: true });
  const next = !showLog;
  await chrome.storage.local.set({ showLog: next });
  return next;
}

// ---------- Status ----------

function setStatus(_tabId, kind, text) {
  chrome.storage.local.set({ lastStatus: { kind, text, at: Date.now() } });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "TOGGLE_LAYER") {
    toggleLayer().then((mode) => sendResponse({ ok: true, mode }));
    return true;
  }
  if (msg?.type === "TOGGLE_LOG") {
    toggleLog(sender.tab).then((showLog) => sendResponse({ ok: showLog != null, showLog }));
    return true;
  }
  if (msg?.type === "START_IN_TAB") {
    getLayerMode().then(async (mode) => {
      if (mode !== LAYER.SOLVER) return sendResponse({ started: false });
      await startSolve(msg.tabId, "popup");
      sendResponse({ started: true });
    });
    return true;
  }
  if (msg?.type === "STATUS") {
    setStatus(sender.tab?.id, msg.kind, msg.text);
    return false;
  }
  if (msg?.type !== "SOLVE_QUESTIONS") return false;
  const tabId = sender.tab?.id;
  const progress = (text, kind = "info") => {
    if (tabId != null) chrome.tabs.sendMessage(tabId, { type: "LOG", text, kind }).catch(() => {});
  };
  solve(msg.payload, progress)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: friendlyError(err) }));
  return true; // keep the channel open for the async response
});

// One-time updates of settings saved by older versions.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== "update") return;
  const { fillMigrated, quietMigrated } = await chrome.storage.local.get(["fillMigrated", "quietMigrated"]);
  if (!fillMigrated) await chrome.storage.local.set({ mode: "fill", fillMigrated: true });
  if (!quietMigrated) {
    await chrome.storage.local.set({ showNotes: false, showToasts: false, quietMigrated: true });
  }
});

/** Ask the tab's content script to solve; inject it on demand (activeTab) if missing. */
async function startSolve(tabId, source = "shortcut") {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "START_SOLVE", source });
    if (res?.started) return;
  } catch {
    /* no live content script in this tab */
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    await chrome.tabs.sendMessage(tabId, { type: "START_SOLVE", source });
  } catch (err) {
    setStatus(tabId, "error", `Could not start: ${err?.message || err}. Open the form in the active tab and press Alt+Shift+S, or use the extension popup.`);
  }
}

chrome.commands.onCommand.addListener(async (command, commandTab) => {
  if (command === "toggle-layer") {
    toggleLayer();
    return;
  }
  if (command === "toggle-log") {
    toggleLog(commandTab);
    return;
  }
  if (command !== "solve-form") return;
  if ((await getLayerMode()) !== LAYER.SOLVER) return;
  const tab = commandTab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (tab?.id && tab.url?.startsWith("https://docs.google.com/forms/")) startSolve(tab.id, "shortcut");
});
