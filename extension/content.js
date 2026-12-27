// Content script for docs.google.com/forms: extracts the questions on the
// current page, sends them to the background worker, then highlights and
// (optionally) fills in the answers. It never submits the form.
(() => {
  // A copy left over from before an extension reload is "orphaned" (chrome.runtime.id is gone).
  // Only skip loading if a *live* copy is already running in this page.
  const alive = () => {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };
  if (window.__gfSolverAlive?.()) return;
  window.__gfSolverAlive = alive;
  document.querySelectorAll(".gfs-fab, .gfs-toast, .gfs-log, .gfs-note").forEach((el) => el.remove());

  const OTHER_VALUE = "__other_option__";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Models sometimes emit typographic hyphens/dashes (e.g. U+2011 non-breaking
  // hyphen between words in an option) instead of ASCII "-"; normalize them so
  // option text still matches what Google Forms renders.
  const DASH_CHARS = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
  const NON_BREAKING_SPACES = /[\u00A0\u2007\u202F]/g;
  const clean = (s) =>
    (s || "")
      .normalize("NFKC")
      .replace(DASH_CHARS, "-")
      .replace(NON_BREAKING_SPACES, " ")
      .replace(/\s+/g, " ")
      .replace(/\s*\*\s*$/, "")
      .trim();
  const norm = (s) =>
    clean(s)
      .toLowerCase()
      .replace(/-/g, " ")
      .replace(/[.,;:!?'"`’‘“”()]/g, "")
      .replace(/\s+/g, " ")
      .trim();

  // ---------- Extraction ----------

  function optionLabel(el) {
    const v = el.getAttribute("data-value") ?? el.getAttribute("data-answer-value");
    if (v === OTHER_VALUE) return "Other";
    return clean(v || el.getAttribute("aria-label") || el.innerText);
  }

  function itemTitle(item) {
    const heading = item.querySelector('[role="heading"]');
    return clean(heading ? heading.innerText : "");
  }

  function itemDescription(item, title) {
    const heading = item.querySelector('[role="heading"]');
    if (!heading) return "";
    // The description usually sits right after the heading block.
    const block = heading.parentElement?.parentElement;
    const sibling = block?.nextElementSibling;
    const text = clean(sibling?.innerText);
    if (!text || text === title || sibling.querySelector("input,textarea,[role=radio],[role=checkbox],[role=listbox]")) return "";
    return text.slice(0, 1500);
  }

  function itemImages(item) {
    return [...item.querySelectorAll("img")]
      .map((img) => img.src)
      .filter((src) => /^https:\/\//.test(src) && !/\/forms\/.*icon|gstatic\.com\/images\/icons/.test(src));
  }

  function extractItem(item, id) {
    const title = itemTitle(item);
    if (!title) return null;
    const base = {
      id,
      title,
      description: itemDescription(item, title),
      required: !!item.querySelector('[aria-label*="Required"], [aria-required="true"]'),
      images: itemImages(item),
    };

    const radioGroups = [...item.querySelectorAll('[role="radiogroup"]')];
    if (radioGroups.length > 1) {
      const rows = radioGroups.map((g) => clean(g.getAttribute("aria-label")) || clean(g.innerText.split("\n")[0]));
      const columns = [...radioGroups[0].querySelectorAll('[role="radio"]')].map(optionLabel);
      return { ...base, type: "grid_radio", rows, columns, _el: { rowEls: radioGroups } };
    }

    const checkboxGroups = [...item.querySelectorAll('[role="group"]')].filter((g) => g.querySelector('[role="checkbox"]'));
    if (checkboxGroups.length > 1) {
      const rows = checkboxGroups.map((g) => clean(g.getAttribute("aria-label")) || clean(g.innerText.split("\n")[0]));
      const columns = [...checkboxGroups[0].querySelectorAll('[role="checkbox"]')].map(optionLabel);
      return { ...base, type: "grid_checkbox", rows, columns, _el: { rowEls: checkboxGroups } };
    }

    const radios = [...item.querySelectorAll('[role="radio"]')];
    if (radios.length) {
      const options = radios.map(optionLabel);
      const isScale = options.length > 1 && options.every((o) => /^-?\d+$/.test(o));
      return { ...base, type: isScale ? "scale" : "radio", options, _el: { optionEls: radios } };
    }

    const checkboxes = [...item.querySelectorAll('[role="checkbox"]')];
    if (checkboxes.length) {
      return { ...base, type: "checkbox", options: checkboxes.map(optionLabel), _el: { optionEls: checkboxes } };
    }

    const listbox = item.querySelector('[role="listbox"]');
    if (listbox) {
      const options = [...new Set(
        [...listbox.querySelectorAll('[role="option"]')]
          .map((o) => o.getAttribute("data-value"))
          .filter((v) => v && v.trim()),
      )];
      return { ...base, type: "dropdown", options, _el: { listbox } };
    }

    const textarea = item.querySelector("textarea");
    if (textarea) return { ...base, type: "paragraph", _el: { input: textarea } };

    const input = item.querySelector('input[type="text"], input[type="email"], input[type="number"], input[type="url"], input:not([type])');
    if (input && !item.querySelector('input[type="date"], input[type="time"]')) {
      return { ...base, type: "short", _el: { input } };
    }
    return null; // date/time/file upload and unknown widgets are skipped
  }

  function extractForm() {
    const items = [...document.querySelectorAll('form [role="listitem"], [role="list"] > [role="listitem"]')];
    const unique = [...new Set(items)];
    const questions = [];
    unique.forEach((item) => {
      const q = extractItem(item, questions.length + 1);
      if (q) {
        q._item = item;
        questions.push(q);
      }
    });
    const titleEl = document.querySelector('[role="heading"][aria-level="1"]') || document.querySelector("title");
    const form = { title: clean(titleEl?.innerText || document.title), description: "" };
    return { form, questions };
  }

  // ---------- Matching & filling ----------

  function matchOption(wanted, labels) {
    const w = norm(wanted);
    let i = labels.findIndex((l) => clean(l) === clean(wanted));
    if (i < 0) i = labels.findIndex((l) => norm(l) === w);
    if (i < 0 && w) i = labels.findIndex((l) => norm(l).startsWith(w) || w.startsWith(norm(l)) && norm(l).length > 2);
    if (i < 0 && w) i = labels.findIndex((l) => norm(l).includes(w) || (w.includes(norm(l)) && norm(l).length > 2));
    return i;
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const isOn = (el) => el.getAttribute("aria-checked") === "true";
  let fillMode = true;

  // Outlines are only used in highlight mode; in fill mode the answer itself is selected.
  function mark(el) {
    if (!fillMode) el?.classList.add("gfs-suggested");
  }

  // ---------- Scroll lock ----------
  // Clicking options makes the page jump to each one (focus scrolls it into view).
  // While answers are being filled in, keep the page pinned where the user left it.
  let scrollLock = null;

  function lockScroll() {
    if (scrollLock) return;
    const x = window.scrollX;
    const y = window.scrollY;
    const root = document.documentElement;
    const prevBehavior = root.style.scrollBehavior;
    root.style.scrollBehavior = "auto";
    const restore = () => {
      if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
    };
    window.addEventListener("scroll", restore, { passive: true });
    scrollLock = { restore, prevBehavior };
  }

  async function unlockScroll() {
    if (!scrollLock) return;
    const { restore, prevBehavior } = scrollLock;
    restore();
    await sleep(150); // catch late scrolls triggered by the last click
    restore();
    window.removeEventListener("scroll", restore);
    document.documentElement.style.scrollBehavior = prevBehavior;
    scrollLock = null;
  }

  // Click an option and make sure Google Forms registered it.
  async function press(el) {
    const before = isOn(el);
    el.click();
    scrollLock?.restore();
    await sleep(80);
    if (isOn(el) !== before) return true;
    const opts = { bubbles: true, cancelable: true, view: window };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, opts));
    }
    scrollLock?.restore();
    await sleep(80);
    return isOn(el) !== before;
  }

  async function applyChoiceList(els, labels, wanted, fill, exclusive) {
    const targets = new Set();
    for (const w of wanted) {
      const i = matchOption(w, labels);
      if (i >= 0) targets.add(i);
    }
    els.forEach((el, i) => {
      if (targets.has(i)) mark(el);
    });
    if (!fill) return targets.size;
    for (let i = 0; i < els.length; i++) {
      const want = targets.has(i);
      if (want !== isOn(els[i]) && (want || !exclusive)) await press(els[i]);
    }
    // Count only options that actually ended up selected, so a failed click
    // is reported as an unanswered question instead of a silent success.
    let applied = 0;
    for (const i of targets) if (isOn(els[i])) applied++;
    return applied;
  }

  async function fillDropdown(listbox, value) {
    listbox.click();
    await sleep(350);
    const opts = [...document.querySelectorAll(`[role="option"]`)].filter((o) => o.getAttribute("data-value") === value);
    const visible = opts.filter((o) => o.offsetParent !== null);
    const target = visible[visible.length - 1] || opts[opts.length - 1];
    if (target) target.click();
    else document.body.click();
    scrollLock?.restore();
    await sleep(250);
  }

  let showNotes = true;

  function showNote(q, answer, summary) {
    q._item.querySelector(".gfs-note")?.remove();
    if (!showNotes) return;
    const note = document.createElement("div");
    note.className = `gfs-note gfs-conf-${answer?.confidence || "low"}`;
    const head = document.createElement("div");
    head.className = "gfs-note-head";
    head.textContent = summary ? `${fillMode ? "Answered" : "Suggested"}: ${summary}` : "No answer given";
    const conf = document.createElement("span");
    conf.className = "gfs-conf";
    conf.textContent = answer?.confidence ? `${answer.confidence} confidence` : "";
    head.appendChild(conf);
    note.appendChild(head);
    if (answer?.explanation) {
      const exp = document.createElement("div");
      exp.className = "gfs-note-exp";
      exp.textContent = answer.explanation;
      note.appendChild(exp);
    }
    q._item.appendChild(note);
  }

  async function applyAnswer(q, answer, fill) {
    if (!answer) {
      showNote(q, null, "");
      return false;
    }
    const choices = answer.choices || [];
    switch (q.type) {
      case "radio":
      case "scale": {
        const n = await applyChoiceList(q._el.optionEls, q.options, choices.slice(0, 1), fill, true);
        showNote(q, answer, choices.join(", "));
        return n > 0;
      }
      case "checkbox": {
        const n = await applyChoiceList(q._el.optionEls, q.options, choices, fill, false);
        showNote(q, answer, choices.join(", "));
        return n > 0;
      }
      case "dropdown": {
        const i = matchOption(choices[0] || "", q.options);
        if (i >= 0) {
          mark(q._el.listbox);
          if (fill) await fillDropdown(q._el.listbox, q.options[i]);
        }
        showNote(q, answer, i >= 0 ? q.options[i] : choices[0]);
        return i >= 0;
      }
      case "grid_radio":
      case "grid_checkbox": {
        const role = q.type === "grid_radio" ? "radio" : "checkbox";
        const parts = [];
        for (const r of answer.grid || []) {
          const rowIdx = matchOption(r.row, q.rows);
          if (rowIdx < 0) continue;
          const rowEl = q._el.rowEls[rowIdx];
          const els = [...rowEl.querySelectorAll(`[role="${role}"]`)];
          const wanted = role === "radio" ? r.choices.slice(0, 1) : r.choices;
          const n = await applyChoiceList(els, els.map(optionLabel), wanted, fill, role === "radio");
          if (n > 0) parts.push(`${q.rows[rowIdx]} → ${r.choices.join(", ")}`);
        }
        showNote(q, answer, parts.join("; "));
        return parts.length > 0;
      }
      case "short":
      case "paragraph":
        if (answer.text) {
          mark(q._el.input);
          if (fill && q._el.input.value !== answer.text) setNativeValue(q._el.input, answer.text);
        }
        showNote(q, answer, answer.text);
        return !!answer.text;
    }
    return false;
  }

  // ---------- UI ----------

  const ui = { showToasts: false, showLog: true };
  let layerMode = "solver";
  let busy = false;
  let answered = 0;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // ---------- Status shown as native-looking Yes/No questions ----------
  // Two cards max: "Did it start?" and "Did it work?".

  const YES_NO = ["Yes", "No"];

  /** picked: 0 = Yes, 1 = No */
  function buildCard(spec) {
    const card = el("div", "q-card");
    card.appendChild(el("div", "q-title", spec.title));
    const opts = card.appendChild(el("div", "q-opts"));
    YES_NO.forEach((label, i) => {
      const on = i === spec.picked;
      const row = el("div", `q-opt${on ? " q-on" : ""}`);
      row.append(el("span", `q-mark q-ring${on ? " q-mark-on" : ""}`), el("span", "q-label", label));
      opts.appendChild(row);
    });
    if (spec.feedback) card.appendChild(el("div", "q-fb q-fb-error", `✗ ${spec.feedback}`));
    return card;
  }

  const logState = {
    root: null,
    cards: [],

    reset() {
      this.cards = [];
      this.root?.remove();
      this.root = null;
    },

    show(cards) {
      this.cards = cards;
      this.render();
    },

    render() {
      if (!this.cards.length) {
        this.root?.remove();
        this.root = null;
        return;
      }
      if (!this.root) this.root = el("div", "q-log");
      this.root.replaceChildren(...this.cards.map(buildCard));
      // Hiding only changes visibility; the cards stay in the DOM for the hotkey to restore.
      this.root.classList.toggle("q-log-hidden", !ui.showLog);
      if (this.root.isConnected) return;
      // After the question list (outside it, so it is never read as a question).
      const anchor = document.querySelector('form [role="list"]') || document.querySelector('[role="list"]');
      if (anchor) anchor.after(this.root);
      else (document.querySelector("form") || document.body).appendChild(this.root);
    },
  };

  const button = document.createElement("button");
  button.className = "gfs-fab";
  button.type = "button";
  button.textContent = "✨ Solve";
  button.title = "Answer the questions on this page with AI (Alt+Shift+S)";
  button.hidden = true;

  const toast = document.createElement("div");
  toast.className = "gfs-toast";

  /** Report progress: badge on the extension icon (always) + on-page toast (if enabled). */
  function say(text, kind = "info", ms = 5000) {
    if (alive()) chrome.runtime.sendMessage({ type: "STATUS", kind, text }).catch(() => {});
    if (!ui.showToasts) return;
    toast.textContent = text;
    toast.dataset.kind = kind;
    toast.classList.add("gfs-show");
    clearTimeout(say._t);
    if (ms) say._t = setTimeout(() => toast.classList.remove("gfs-show"), ms);
  }

  function applyUi() {
    button.hidden = true;
    if (!ui.showToasts) toast.classList.remove("gfs-show");
    logState.render();
  }

  function clearMarks() {
    document.querySelectorAll(".gfs-note").forEach((n) => n.remove());
    document.querySelectorAll(".gfs-suggested").forEach((n) => n.classList.remove("gfs-suggested"));
  }

  async function run(source = "button") {
    if (layerMode !== "solver" || !alive() || busy) return;
    busy = true;
    clearMarks();
    const startCard = { title: "Did it start?", picked: 0 };
    logState.reset();
    logState.show([startCard]);
    button.disabled = true;
    button.textContent = "Thinking…";
    try {
      const { form, questions } = extractForm();
      if (!questions.length) throw new Error("No supported questions found on this page.");
      say(`Solving ${questions.length} question${questions.length > 1 ? "s" : ""}…`, "working", 0);

      const payload = {
        form,
        questions: questions.map(({ _el, _item, ...rest }) => rest),
      };
      const res = await chrome.runtime.sendMessage({ type: "SOLVE_QUESTIONS", payload });
      if (!res?.ok) throw new Error(res?.error || "Unknown error");

      const byId = new Map(res.answers.map((a) => [a.id, a]));
      const fill = res.mode !== "highlight";
      fillMode = fill;
      showNotes = !!res.showNotes;
      answered = 0;
      if (fill) lockScroll();
      try {
        for (const q of questions) {
          const answer = byId.get(q.id) || null;
          if (await applyAnswer(q, answer, fill)) answered++;
        }
      } finally {
        await unlockScroll();
      }

      const missing = questions.length - answered;
      if (missing > 0) {
        logState.show([
          startCard,
          {
            title: "Did it work?",
            picked: 1,
            feedback: `${missing} question${missing === 1 ? " was" : "s were"} left unanswered.`,
          },
        ]);
        say(`Answered ${answered} of ${questions.length} question(s) — ${missing} left unanswered.`, "error", 9000);
        return;
      }
      logState.show([startCard, { title: "Did it work?", picked: 0 }]);
      const summary = fill
        ? `Answered ${answered} of ${questions.length} question(s). Review before submitting.`
        : `Highlighted ${answered} suggestion(s).`;
      say(summary + (res.note ? ` (${res.note})` : ""), "ok", 7000);
    } catch (err) {
      const msg = err?.message || String(err);
      say(msg, "error", 9000);
      logState.show([startCard, { title: "Did it work?", picked: 1, feedback: msg }]);
    } finally {
      busy = false;
      button.disabled = false;
      button.textContent = "✨ Solve";
    }
  }

  // ---------- Wiring ----------

  button.addEventListener("click", () => run("button"));
  document.body.append(button, toast);

  chrome.storage.local
    .get({ layerMode: "solver", showToasts: false, showLog: true })
    .then((s) => {
      layerMode = s.layerMode === "cover" ? "cover" : "solver";
      Object.assign(ui, { showToasts: !!s.showToasts, showLog: !!s.showLog });
      applyUi();
    });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let changed = false;
    for (const k of Object.keys(ui)) {
      if (k in changes) {
        ui[k] = !!changes[k].newValue;
        changed = true;
      }
    }
    if (changed) applyUi();
    if ("layerMode" in changes) {
      // Only gates hotkeys; the page UI is left untouched when layers switch.
      layerMode = changes.layerMode.newValue === "solver" ? "solver" : "cover";
    }
  });

  // In-page hotkeys, only in solver layer. The browser commands also deliver these;
  // this listener covers a focused page/frame where the page sees the key first.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!alive()) return;
      if (layerMode !== "solver") return;
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
      if (e.code === "KeyS") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) run("hotkey");
      } else if (e.code === "KeyH") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) chrome.runtime.sendMessage({ type: "TOGGLE_LOG" }).catch(() => {});
      }
    },
    true,
  );

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "START_SOLVE") {
      if (layerMode !== "solver") {
        sendResponse({ started: false });
        return;
      }
      run(msg.source || "shortcut");
      sendResponse({ started: true });
    } else if (msg?.type === "CLEAR_MARKS") {
      clearMarks();
      logState.reset();
      sendResponse({ cleared: true });
    } else if (msg?.type === "PING") {
      sendResponse({ ok: true, questions: extractForm().questions.length });
    }
  });
})();
