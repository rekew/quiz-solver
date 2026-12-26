# Google Forms Solver (Chrome extension)

Reads the questions on the current page of a Google Form, asks Claude for answers,
and highlights (or fills in) the suggested answers. It never submits the form.

## Build & install

```bash
npm install
npm run build          # bundles src/background.js -> extension/background.js
```

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → pick the `extension/` folder.
3. Click the extension icon, pick a provider and paste its key:
   - **Groq (default, free):** key from https://console.groq.com/keys. Default model
     `openai/gpt-oss-120b`, with `openai/gpt-oss-20b` as backup when the limit is hit
     (Groq limits are per model). Use **Load models** to see what your key can use.
   - **Google Gemini (free):** key from https://aistudio.google.com/apikey (no card).
     Use **Load models** to see what your key can use. If the free limit is hit, it can
     switch to Flash-Lite automatically.
   - **OpenRouter / other:** pick "Custom" or OpenRouter in the same Groq section.
   - **Anthropic Claude:** paid API key from console.anthropic.com.

## Use

Open a Google Form and click the **✨ Solve** button (bottom-right), the popup's
**Solve this page** button, or press **Alt+Shift+S**. Each question gets a note with the
suggested answer, a confidence level and a short explanation. Multi-page forms: solve each
page, then click Next.

Modes:
- **Answer automatically** (default) – clicks the options, picks dropdown values and types
  text answers by itself. A small note with the answer and a short reason appears under each
  question (turn off "Show answer notes" to hide them).
- **Only highlight suggestions** – outlines the suggested options without selecting anything.

After solving, two status cards appear at the end of the form styled like native form
questions: "Did it start?" (yes as soon as solving begins) and "Did it work?" (yes only if
every question was actually answered; otherwise no with the reason). Toggle "Show status
cards at the end of the form" in the popup.

Hotkey: **Alt+Shift+S** (⌥⇧S on Mac) on any form page. Change it at `chrome://extensions/shortcuts`.

Supported: multiple choice, checkboxes, dropdown, linear scale, multiple-choice grid,
checkbox grid, short answer, paragraph. Skipped: date, time, file upload.

## Files

- `src/background.js` – service worker; calls Gemini, an OpenAI-compatible API, or Claude.
- `extension/content.js` / `content.css` – extracts questions from the form DOM, applies answers.
- `extension/popup.html` / `popup.js` – settings (stored in `chrome.storage.local`).

API keys live only in your browser's extension storage and are sent only to the
provider you picked.
