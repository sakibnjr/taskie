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

// Click a task's own Start / Done button on the Mugnee 360 page (injected into the page).
// Works without knowing the page's class names: it finds the element that shows the task
// title, then walks up to the nearest container that holds a matching button.
// Also refreshes the extension's data right after the click.
function clickTaskInPage(title, label) {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const want = norm(title);
  const words = label === "Start" ? ["start", "start work", "start task", "resume"]
    : label === "Done" ? ["done", "mark done", "mark as done", "complete", "finish"]
    : label === "Pause" ? ["pause", "pause work", "pause task", "hold"]
    : [norm(label)];
  const isMatch = (b) => !b.disabled && words.includes(norm(b.textContent || b.getAttribute("aria-label") || b.title));
  // Elements whose own text is the task title (skip big containers).
  const titles = [...document.querySelectorAll("body *")].filter((e) =>
    e.children.length <= 2 && norm(e.textContent) === want && !e.closest("button"));
  for (const t of titles) {
    let box = t.parentElement;
    for (let i = 0; i < 6 && box; i++) {
      // Stop before a container that holds more than one task.
      const btn = [...box.querySelectorAll("button, [role=button]")].find(isMatch);
      if (btn) {
        btn.click();
        setTimeout(() => { try { window.__mta && window.__mta.sync(); } catch (e) {} }, 1200);
        return "ok";
      }
      box = box.parentElement;
    }
  }
  if (!titles.length) return "Task not found on the Mugnee 360 page. Open My Work Plan (Today).";
  return "The " + label + " button for this task was not found on the Mugnee 360 page.";
}

