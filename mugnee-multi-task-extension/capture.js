// Shared by popup.js and background.js.
// addTasksInPage() is injected into the 360.mugnee.com page with chrome.scripting.executeScript.
// It types each item into the quick capture bar (form.pt-capture), picks the "Save as" type,
// submits, and waits until the box is cleared (= the app accepted it).
async function addTasksInPage(tasks, type, delay) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Progress for the popup; when nobody listens (e.g. right-click add), ignore the error.
  const report = (done) => { try { const p = chrome.runtime.sendMessage({ type: "mta-progress", done, total: tasks.length }); if (p && p.catch) p.catch(() => {}); } catch (e) {} };

  const input = document.querySelector('form.pt-capture input[aria-label="Capture"]')
    || document.querySelector('input[placeholder*="capture" i]');
  if (!input) return { ok: 0, failed: tasks.length, error: "Capture box not found. Open the My Workspace page." };

  const box = input.closest("form") || input.parentElement;
  const select = box.querySelector('select[aria-label="Save as"]') || box.querySelector("select");
  const findAddBtn = () => box.querySelector('button[type="submit"]')
    || [...box.querySelectorAll("button")].find((b) => /^\s*add\s*$/i.test(b.textContent));

  const setNative = (el, value) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  };

  const applyType = () => {
    if (!type || !select || select.value === type) return;
    const opt = [...select.options].find((o) => o.value.toLowerCase() === type.toLowerCase());
    if (!opt) return;
    setNative(select, opt.value);
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };

  let ok = 0;
  const failedTasks = [];
  report(0);
  for (let i = 0; i < tasks.length; i++) {
    const text = tasks[i];
    applyType();
    input.focus();
    setNative(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(150);

    const btn = findAddBtn();
    if (btn && !btn.disabled) {
      btn.click();
    } else if (box.tagName === "FORM" && box.requestSubmit) {
      box.requestSubmit();
    } else {
      const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true };
      input.dispatchEvent(new KeyboardEvent("keydown", opts));
      input.dispatchEvent(new KeyboardEvent("keyup", opts));
    }

    let cleared = false;
    for (let t = 0; t < 20; t++) {
      await sleep(200);
      if (input.value !== text) { cleared = true; break; }
    }
    if (cleared) ok++; else failedTasks.push(text);
    report(i + 1);
    if (i < tasks.length - 1) await sleep(delay);
  }
  return { ok, failed: failedTasks.length, failedTasks };
}

// Click a task's own Start / Pause / Done button on the Mugnee 360 page (injected into the page).
// Mugnee 360 (Dec 2026): each task in My Work Plan is a `.mwl` block with the title in
// <strong title="...">, an icon-only ✓ (`.mwl-check`, "Mark <title> done"), a Pause button
// (`.is-pause`, "Pause <title>") and a "Resume" / Start button. Falls back to a generic search
// (find the title, walk up to the nearest matching button) if the markup changes again.
// Also refreshes the extension's data right after the click.
async function clickTaskInPage(title, label) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const want = norm(title);
  const words = label === "Start" ? ["start", "start work", "start task", "resume", "resume work"]
    : label === "Done" ? ["done", "mark done", "mark as done", "complete", "finish"]
    : label === "Pause" ? ["pause", "pause work", "pause task", "hold"]
    : [norm(label)];
  const visible = (e) => !!e && (e.checkVisibility ? e.checkVisibility() : e.offsetParent !== null);

  const isMatch = (b) => {
    if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
    const a = norm(b.getAttribute("aria-label")), tx = norm(b.textContent), ti = norm(b.title), cls = " " + b.className + " ";
    if (label === "Done" && !/not done|undo|reopen/.test(a + " " + ti)) {
      if (cls.includes(" mwl-check ") || /^mark .+ done$/.test(a)) return true;
    }
    if (label === "Pause" && (cls.includes(" is-pause ") || a.startsWith("pause "))) return true;
    if (label === "Start" && (/ is-(start|resume|play) /.test(cls) || /^(start|resume) /.test(a))) return true;
    return [a, tx, ti].some((v) => v && words.includes(v));
  };
  const buttonsIn = (box) => [...box.querySelectorAll("button, [role=button]")].filter(isMatch);

  // New layout: the task's own .mwl block.
  const findRow = () => [...document.querySelectorAll(".mwl")].find((row) => {
    const s = row.querySelector(".mwl-text strong, strong[title]");
    return s && norm(s.getAttribute("title") || s.textContent) === want;
  });
  // Any layout: an element whose own text is the title, then up to 6 parents.
  const findGeneric = () => {
    const titles = [...document.querySelectorAll("body *")].filter((e) =>
      e.children.length <= 2 && (norm(e.textContent) === want || norm(e.getAttribute("title")) === want) && !e.closest("button:not(.mwl-main)"));
    for (const t of titles) {
      let box = t.parentElement;
      for (let i = 0; i < 6 && box; i++) {
        const btn = buttonsIn(box)[0];
        if (btn) return btn;
        box = box.parentElement;
      }
    }
    return null;
  };
  const find = () => { const row = findRow(); return (row && buttonsIn(row)[0]) || findGeneric(); };

  let btn = find();
  if (!btn) {
    // The task may be hidden by another tab (Done, Pending...): show Today's, then All work.
    for (const name of ["today's", "all work"]) {
      const tab = [...document.querySelectorAll(".mwp-tabs [role=tab], [role=tablist] [role=tab]")]
        .find((b) => norm((b.querySelector("span") || b).textContent) === name);
      if (!tab) continue;
      tab.click();
      await sleep(700);
      if ((btn = find())) break;
    }
  }
  if (!btn) {
    return findRow() || [...document.querySelectorAll("strong[title]")].some((e) => norm(e.getAttribute("title")) === want)
      ? "The " + label + " button for this task was not found on the Mugnee 360 page."
      : "Task not found on the Mugnee 360 page. Open My Workspace (My Work Plan, Today).";
  }

  // Note which dialogs are already open, so a new one (e.g. "Save start time & Done") can be noticed.
  const dlgs = () => [...document.querySelectorAll("dialog, [role=dialog], [aria-modal=true]")].filter(visible);
  const before = new Set(dlgs());
  btn.click();
  setTimeout(() => { try { window.__mta && window.__mta.sync(); } catch (e) {} }, 1200);
  await sleep(600);
  if (dlgs().some((d) => !before.has(d))) return "Mugnee 360 opened a dialog for this task. Finish it on the Mugnee 360 page.";
  return "ok";
}
