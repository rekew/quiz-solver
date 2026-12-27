# SiteTuner (Chrome extension) with a hidden solver layer

The extension's public identity is **SiteTuner — Dark Mode & Page Styles**: dark mode,
sepia, contrast, font size, content width and image hiding for any website, remembered
per domain. Under the hood the Google Forms AI solver lives in a second UI layer.

## Layers and hotkeys

`chrome://extensions` and the toolbar icon always show SiteTuner (name, description,
icon, popup). The runtime layer is stored in `chrome.storage.local.layerMode` (default
`cover`):

- **Cover — SiteTuner**: toolbar popup/options show per-site page style controls. The
  form page itself is untouched: no buttons, no content script, no host permissions.
  `Alt+Shift+S` is ignored.
- **Solver — Google Forms Solver**: the same extension UI (popup and options page)
  shows AI provider settings, keys, models and the Solve button. `Alt+Shift+S` solves
  the form in the active tab.

`Alt+Shift+L` (⌥⇧L on Mac) toggles the layer. It only flips `layerMode` and switches
the extension UI live — nothing is injected into or changed on open tabs. In the
solver layer, `Alt+Shift+H` (⌥⇧H on Mac) hides or shows the status cards under the
form without deleting them or re-running the solver. All hotkeys are in `commands`;
edit them at `chrome://extensions/shortcuts`.

Permissions in the manifest are only `storage`, `activeTab`, `scripting`. No site
access is requested up front. In the solver layer the content script and CSS are
injected on demand into the active form tab when you press `Alt+Shift+S` or click
**Solve this page** in the popup (activeTab user gesture). AI provider hosts are
optional permissions, requested on first Solve / Load models for the selected provider.

## Build & install

```bash
npm install
npm run build          # bundles src/background.js -> extension/background.js
npm test               # e2e: solver + SiteTuner layer (needs Playwright Chromium)
```

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → pick the `extension/` folder.
3. On a form press `Alt+Shift+L` to switch into the solver layer, then `Alt+Shift+S`
   (or open the popup/options and configure a provider):
   - **Groq (default, free):** key from https://console.groq.com/keys. Default model
     `openai/gpt-oss-120b`, backup `openai/gpt-oss-20b` when the limit is hit.
   - **Google Gemini (free):** key from https://aistudio.google.com/apikey.
   - **OpenRouter / other:** pick "Custom" or OpenRouter in the Groq section.
   - **DeepSeek:** paid (cheap) key from https://platform.deepseek.com/api_keys.
   - **Anthropic Claude:** paid key from console.anthropic.com.

## Use

Solver layer: open a Google Form, press **Alt+Shift+S**, click **Solve this page** in
the popup/options, or enable **Show status cards / notes** in settings. Each question
gets a suggested answer, confidence and short explanation. Multi-page forms: solve
each page, then Next. Mode **Answer automatically** fills the form; **Only highlight
suggestions** outlines options without selecting. The form is never submitted.

SiteTuner cover layer: click the toolbar icon on any website and pick a theme, font
size, content width or hide images. Settings are remembered per domain; Reset returns
the site to default styles.

## Files

- `src/background.js` – service worker: AI providers, layer toggle (storage only),
  solve gating + on-demand injection.
- `extension/content.js` / `extension/content.css` – solver extraction, filling,
  notes/status cards.
- `extension/popup.html` / `extension/popup.js` – toolbar popup + options page:
  SiteTuner controls in cover layer, solver settings in solver layer.
- `extension/manifest.json` – SiteTuner identity, action popup, all three commands.
- `tests/e2e.mjs` – solver tests; `tests/layer-e2e.mjs` – SiteTuner/layer tests.

API keys live only in this browser's extension storage and are sent only to the
provider you picked.
