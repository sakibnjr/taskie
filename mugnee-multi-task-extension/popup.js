const SITE = "https://360.mugnee.com/";
const KEY = "mta-tracker";
const $ = (id) => document.getElementById(id);

let connected = false;
let busy = false;
let tabId = null;
let tracker = null;

// ================= Helpers =================
const pad = (n) => String(n).padStart(2, "0");

function fmtDur(ms) {
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  if (h) return h + "h " + pad(m % 60) + "m";
  return m ? m + "m" : "<1m";
}

function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (h ? h + ":" + pad(m) : m) + ":" + pad(s % 60);
}

const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function spentOf(rec, now) {
  if (!rec) return 0;
  // Mugnee 360 reports the worked time itself: workedSeconds + the current run (runningSince).
  if (typeof rec.worked === "number") return rec.worked + (rec.running ? Math.max(0, now - rec.running) : 0);
  let t = rec.sessions.reduce((sum, [s, e]) => sum + (e - s), 0);
  if (rec.running) t += now - rec.running;
  return t;
}

function timeToday(now) {
  if (!tracker || !tracker.tasks) return 0;
  // Prefer the site's own "… worked" figure for today (read from My Work Plan).
  const td = tracker.today, d0 = new Date();
  const dayNow = d0.getFullYear() + "-" + String(d0.getMonth() + 1).padStart(2, "0") + "-" + String(d0.getDate()).padStart(2, "0");
  if (td && td.day === dayNow) {
    const anyRunning = (tracker.list || []).some((t) => t.status === "in-progress");
    return td.ms + (td.running && anyRunning ? Math.max(0, now - td.at) : 0);
  }
  const d = new Date();
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Merge all sessions of all tasks, so time when two tasks ran together counts once.
  const spans = [];
  for (const rec of Object.values(tracker.tasks)) {
    for (const [s, e] of rec.sessions || []) if (e > start) spans.push([Math.max(s, start), Math.min(e, now)]);
    if (rec.running) spans.push([Math.max(rec.running, start), now]);
  }
  spans.sort((x, y) => x[0] - y[0]);
  let total = 0, curS = 0, curE = 0;
  for (const [s, e] of spans) {
    if (e <= s) continue;
    if (s > curE) { total += curE - curS; curS = s; curE = e; }
    else if (e > curE) curE = e;
  }
  return total + (curE - curS);
}

function priorityTag(p) {
  if (!p) return null;
  return el("span", "tag " + p.toLowerCase(), p);
}

// ================= Connection =================
let connState = "";
function setConnection(state, title, text) {
  $("pill").className = "pill " + state;
  $("pillText").textContent = state === "on" ? "Connected" : state === "warn" ? "Not ready" : "Not connected";
  connected = state === "on";
  $("notice").classList.toggle("show", !connected);
  $("noticeTitle").textContent = title || "";
  $("noticeText").textContent = text || "";
  connState = state;
  $("openBtn").style.display = connected ? "none" : "";
  $("openBtn").textContent = state === "warn" ? "Go to My Workspace" : "Open Mugnee 360";
  refreshAddButton();
  refreshPlanButton();
  renderWork();
}

// Wait until a tab has finished loading (max ~20s).
async function waitForTab(id) {
  for (let i = 0; i < 40; i++) {
    try {
      const t = await chrome.tabs.get(id);
      if (t.status === "complete" && !t.discarded) return t;
    } catch (e) { return null; }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

// Find a Mugnee 360 tab anywhere in the browser, so the popup works
// from any tab. Prefers the current tab, then a My Workspace tab.
async function findMugneeTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && (active.url || "").startsWith(SITE)) return active;
  const tabs = await chrome.tabs.query({ url: SITE + "*" });
  if (!tabs.length) return null;
  const pick = tabs.find((t) => !t.discarded && new URL(t.url).pathname === "/") || tabs.find((t) => !t.discarded) || tabs[0];
  if (pick.discarded) {
    // Chrome put the tab to sleep: wake it up in the background.
    await chrome.tabs.reload(pick.id);
    return (await waitForTab(pick.id)) || pick;
  }
  return pick;
}

async function checkConnection() {
  $("pill").className = "pill";
  $("pillText").textContent = "Checking...";
  const tab = await findMugneeTab();
  tabId = tab ? tab.id : null;

  if (!tab) {
    return setConnection("off", "Mugnee 360 is not open", "Open it once in any tab (it can stay in the background). Your last saved task list is shown below.");
  }
  if (tab.status !== "complete") await waitForTab(tab.id);
  try {
    // The page builds itself after loading, so look for the capture box a few times.
    let found = false;
    for (let i = 0; i < 6 && !found; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000));
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => !!document.querySelector('form.pt-capture input[aria-label="Capture"], input[placeholder*="capture" i]'),
      });
      found = !!res.result;
    }
    if (found) {
      setConnection("on");
      syncNow();
    } else {
      setConnection("warn", "My Workspace not found", "The Mugnee 360 tab is on another page or logged out. Open My Workspace there, or press the button below.");
    }
  } catch (e) {
    setConnection("off", "Could not reach the page", "Reload the Mugnee 360 tab, then check again.");
  }
}

// Make sure the watcher runs in the tab (even if the tab was not refreshed
// after installing), then read the task list right now.
async function syncNow() {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (window.__mta ? window.__mta.sync() : "Watcher did not start. Refresh the Mugnee 360 tab."),
    });
    if (res.result && res.result !== "ok") {
      syncProblem = res.result;
      renderWork();
    } else {
      syncProblem = "";
    }
  } catch (e) {
    syncProblem = "Could not read the page: " + e.message;
    renderWork();
  }
}
let syncProblem = "";

$("recheckBtn").addEventListener("click", checkConnection);
// Open Mugnee 360 in a background tab (the current page is not touched),
// then connect to it without closing the popup.
$("openBtn").addEventListener("click", async () => {
  const btn = $("openBtn");
  btn.disabled = true;
  btn.textContent = "Opening...";
  let id = tabId;
  if (connState === "warn" && id !== null) {
    await chrome.tabs.update(id, { url: SITE }); // same tab, stays in the background
  } else {
    id = (await chrome.tabs.create({ url: SITE, active: false })).id;
  }
  await waitForTab(id);
  btn.disabled = false;
  checkConnection();
});

// ================= Floating window =================
// Opens (or focuses) the pinned mini.html tab, which opens the always-on-top window.
$("miniBtn").addEventListener("click", async () => {
  const url = chrome.runtime.getURL("mini.html");
  const { "mta-mini-tab": saved } = await chrome.storage.local.get("mta-mini-tab");
  let tab = saved ? await chrome.tabs.get(saved).catch(() => null) : null;
  if (tab && tab.url !== url) tab = null;
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    tab = await chrome.tabs.create({ url, pinned: true, active: true });
    await chrome.storage.local.set({ "mta-mini-tab": tab.id });
  }
  window.close();
});

// ================= Tabs =================
function showPanel(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.panel === name));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "panel-" + name));
  document.body.dataset.panel = name; // progress shows on the Work tab only
  chrome.storage.local.set({ panel: name });
}
document.querySelectorAll(".tabs button[data-panel]").forEach((b) => b.addEventListener("click", () => showPanel(b.dataset.panel)));

// Bottom-nav shortcut: open Mugnee 360 (reuse an open tab when there is one).
$("siteBtn").addEventListener("click", async () => {
  const [open] = await chrome.tabs.query({ url: SITE + "*" });
  if (open) {
    await chrome.tabs.update(open.id, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: SITE });
  }
  window.close();
});

// ================= Work panel =================
async function siteAction(title, label, btn) {
  if (!connected) return;
  btn.disabled = true;
  btn.textContent = "...";
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: clickTaskInPage, // shared, in capture.js
      args: [title, label],
    });
    if (res.result !== "ok") $("updated").textContent = res.result;
  } catch (e) {
    $("updated").textContent = "Could not reach the page: " + e.message;
  }
  // The content script picks up the change and the list re-renders.
  setTimeout(renderWork, 1500);
}

const ICON = {
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  play: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>',
  dots: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>',
  bars: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.3"/><rect x="14" y="5" width="4" height="14" rx="1.3"/></svg>',
  pause: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM10 9v6M14 9v6"/></svg>',
  stop: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>',
  right: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  playO: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" aria-hidden="true"><path d="M7 4.8v14.4a.8.8 0 0 0 1.2.7l11.5-7.2a.8.8 0 0 0 0-1.4L8.2 4.1A.8.8 0 0 0 7 4.8z"/></svg>',
  chev: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  party: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
};

function actionButton(label, cls, title, icon, iconOnly) {
  const b = el("button", "btn-sm " + cls);
  if (icon) b.insertAdjacentHTML("beforeend", ICON[icon]);
  if (!iconOnly) b.append(label);
  b.setAttribute("aria-label", label + ": " + title);
  b.disabled = !connected;
  b.title = connected ? (iconOnly ? label : "") : "Open Mugnee 360 in this tab first";
  b.addEventListener("click", () => siteAction(title, label, b));
  return b;
}

const TINTS = ["purple", "blue", "orange", "teal", "pink", "green"];
const TILE_ICON = {
  pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>',
  task: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 2h7l6 6v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm6 1.5V9h5.5zM8.5 13a1 1 0 0 0 0 2h7a1 1 0 0 0 0-2zm0 4a1 1 0 0 0 0 2h4a1 1 0 0 0 0-2z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></svg>',
  coffee: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 10h1.5a2.5 2.5 0 0 1 0 5H17M8 3v3M12 3v3"/></svg>',
  party: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z"/></svg>',
};

function tile(tint, icon, small) {
  const t = el("span", "tile" + (small ? " sm" : "") + " tint-" + tint);
  t.innerHTML = TILE_ICON[icon];
  return t;
}

function emptyBox(text, icon) {
  const box = el("div", "empty");
  const ic = el("div", "empty-ic");
  ic.innerHTML = TILE_ICON[icon] || TILE_ICON.coffee;
  ic.firstChild.setAttribute("width", "18");
  ic.firstChild.setAttribute("height", "18");
  box.append(ic, el("div", "", text));
  return box;
}

function renderWork() {
  const now = Date.now();
  const runList = $("runList"), nextList = $("nextList"), doneList = $("doneList"), blockedList = $("blockedList");
  [runList, nextList, doneList, blockedList].forEach((n) => n.replaceChildren());

  if (!tracker || !tracker.list) {
    runList.append(emptyBox(syncProblem || "No task data yet. Open My Workspace in Mugnee 360 (Today view) and your tasks will appear here."));
    $("blockedWrap").hidden = true;
    $("updated").textContent = "";
    return;
  }

  const list = tracker.list;
  const recs = tracker.tasks || {};
  const running = list.filter((t) => t.status === "in-progress");
  const todo = list.filter((t) => t.status === "todo");
  const done = list.filter((t) => t.status === "done");
  const blocked = list.filter((t) => t.status === "blocked");
  const paused = list.filter((t) => t.status === "paused");

  $("sRun").textContent = running.length;
  $("sTodo").textContent = todo.length;
  $("sDone").textContent = done.length;
  $("sTime").textContent = fmtDur(timeToday(now));
  const total = running.length + paused.length + todo.length + done.length + blocked.length;
  const pct = total ? Math.round((done.length / total) * 100) : 0;
  $("sPct").textContent = pct;
  // progress ring: r = 52, circumference = 2 * PI * 52
  const C = 2 * Math.PI * 52;
  $("ringVal").style.strokeDasharray = C;
  $("ringVal").style.strokeDashoffset = C * (1 - pct / 100);
  $("todoCount").textContent = todo.length ? todo.length + " left" : "";

  // ---- Current task(s) ----
  // One dark card. The most recently started task is shown large; any other running
  // tasks sit below it as compact rows (title, live timer, small ✓).
  $("curHead").textContent = running.length > 1 ? "Current tasks" : "Current task";
  if (!running.length) runList.append(emptyBox(paused.length ? "Nothing running right now. Resume a paused task or start the next one." : "Nothing running right now. Start your next task below.", "coffee"));
  const runs = running
    .map((t) => ({ t, rec: recs[t.title] }))
    .sort((a, b) => ((b.rec && b.rec.running) || 0) - ((a.rec && a.rec.running) || 0));
  if (runs.length) {
    const card = el("div", "cur-card" + (runs.length > 1 ? " multi" : ""));
    const { t, rec } = runs[0];
    const main = el("div", "cur-main");
    const left = el("div", "txt");
    left.append(el("p", "cur-title", t.title));
    const meta = el("div", "cur-meta");
    meta.insertAdjacentHTML("beforeend", '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>');
    const timer = el("b", "timer", fmtClock(spentOf(rec, now)));
    timer.dataset.title = t.title;
    meta.append(timer);
    const bits = [];
    if (rec && rec.running) bits.push((rec.approx ? "Tracking since " : "Started ") + fmtTime(rec.started || rec.running));
    if (t.priority) bits.push(t.priority);
    if (bits.length) meta.append(el("span", "", "· " + bits.join(" · ")));
    left.append(meta);
    const btns = el("div", "cur-btns");
    btns.append(actionButton("Pause", "cur-pause", t.title, "bars", true), actionButton("Done", "cur-done", t.title, "check", true));
    main.append(left, btns);
    card.append(main);

    if (runs.length > 1) {
      const more = el("div", "cur-more");
      for (const x of runs.slice(1)) {
        const row = el("div", "cur-row");
        const name = el("div", "cur-row-name", x.t.title);
        name.title = x.t.title + (x.rec && x.rec.running ? " · started " + fmtTime(x.rec.started || x.rec.running) : "");
        const tm = el("b", "timer cur-row-time", fmtClock(spentOf(x.rec, now)));
        tm.dataset.title = x.t.title;
        row.append(name, tm, actionButton("Pause", "cur-pause sm", x.t.title, "bars", true), actionButton("Done", "cur-done sm", x.t.title, "check", true));
        more.append(row);
      }
      card.append(more);
    }
    runList.append(card);
  }

  // ---- Paused ---- ▶ tile resumes the task (the site's Start/Resume button)
  $("pausedWrap").hidden = !paused.length;
  $("pausedList").replaceChildren();
  $("pausedCount").textContent = paused.length ? String(paused.length) : "";
  paused.forEach((t) => {
    const r = el("div", "next-card is-paused");
    const txt = el("div", "txt");
    txt.append(el("div", "name", t.title));
    const sp = spentOf(recs[t.title], now);
    txt.append(el("div", "sub", ["Paused", sp ? fmtDur(sp) + " so far" : "", t.priority].filter(Boolean).join(" · ")));
    const b = actionButton("Start", "play-tile", t.title, "playO", true);
    b.title = connected ? "Resume" : b.title;
    b.setAttribute("aria-label", "Resume: " + t.title);
    r.append(b, txt);
    $("pausedList").append(r);
  });

  // ---- Blocked ----
  $("blockedWrap").hidden = !blocked.length;
  for (const t of blocked) {
    const row = el("div", "row");
    const txt = el("div", "txt");
    txt.append(el("div", "name", t.title));
    if (t.reason) txt.append(el("div", "sub", "Reason: " + t.reason));
    const spent = spentOf(recs[t.title], now);
    row.append(tile("pink", "stop", true), txt, el("span", "spent" + (spent ? "" : " none"), spent ? fmtDur(spent) : "-"));
    blockedList.append(row);
  }

  // ---- Up next ---- one card per task: ▶ tile (Start), title + priority, › (open in Mugnee 360)
  if (!todo.length) {
    nextList.append(emptyBox("No tasks left for today. Great work!", "party"));
  } else {
    todo.forEach((t) => {
      const r = el("div", "next-card");
      const txt = el("div", "txt");
      txt.append(el("div", "name", t.title));
      const sp = spentOf(recs[t.title], now);
      txt.append(el("div", "sub", [t.priority, sp ? fmtDur(sp) + " so far" : ""].filter(Boolean).join(" · ")));
      const go = el("button", "chev-btn");
      go.innerHTML = ICON.right;
      go.title = "Open in Mugnee 360";
      go.setAttribute("aria-label", "Open " + t.title + " in Mugnee 360");
      go.addEventListener("click", () => $("siteBtn").click());
      r.append(actionButton("Start", "play-tile", t.title, "playO", true), txt, go);
      nextList.append(r);
    });
  }

  // ---- Done today (collapsible) ----
  if (done.length) {
    const det = el("details", "done-box");
    det.open = doneOpen;
    det.addEventListener("toggle", () => { doneOpen = det.open; });
    const sum = el("summary", "done-sum");
    const txt = el("div", "txt");
    const total = done.reduce((s, t) => s + spentOf(recs[t.title], now), 0);
    txt.append(el("b", "", "Done today · " + done.length), el("div", "sub", total ? fmtDur(total) + " tracked on finished tasks" : "Tap to see finished tasks"));
    const chev = el("span", "chev");
    chev.innerHTML = ICON.chev;
    sum.append(tile("green", "check", true), txt, chev);

    const box = el("div", "list");
    done.forEach((t) => {
      const rec = recs[t.title];
      const r = el("div", "row");
      const txt2 = el("div", "txt");
      txt2.append(el("div", "name", t.title));
      if (rec && rec.doneAt) txt2.append(el("div", "sub", "Finished at " + fmtTime(rec.doneAt)));
      const s = spentOf(rec, now);
      r.append(txt2, el("span", "spent" + (s ? "" : " none"), s ? fmtDur(s) : "Not tracked"));
      box.append(r);
    });
    det.append(sum, box);
    doneList.append(det);
  }

  const ago = Math.round((now - (tracker.updatedAt || now)) / 60000);
  $("updated").textContent = ago < 1 ? "Synced with Mugnee 360 just now" : "Synced " + ago + " min ago";
}
let doneOpen = false;

// ================= Greeting =================
const ICONS = {
  sun: '<svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="5"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 1.5v2.5M12 20v2.5M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M1.5 12H4M20 12h2.5M4.6 19.4l1.8-1.8M17.6 6.4l1.8-1.8"/></g></svg>',
  sunset: '<svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 17a7 7 0 0 1 14 0z"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 20.5h20M12 3v3M4.2 9.2l1.6 1.6M19.8 9.2l-1.6 1.6"/></g></svg>',
  moon: '<svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/></svg>',
};

function greetingFor(h) {
  if (h >= 5 && h < 12) return { text: "Good morning", cls: "morning", icon: ICONS.sun };
  if (h >= 12 && h < 14) return { text: "Good noon", cls: "noon", icon: ICONS.sun };
  if (h >= 14 && h < 17) return { text: "Good afternoon", cls: "afternoon", icon: ICONS.sunset };
  return { text: "Good evening", cls: "evening", icon: ICONS.moon };
}

let lastGreet = "";
function renderGreeting() {
  const now = new Date();
  const g = greetingFor(now.getHours());
  // The time-of-day icon was removed from the topbar (user request); only update it if present.
  if (g.cls !== lastGreet && $("helloIcon")) {
    lastGreet = g.cls;
    $("helloIcon").className = "hello-icon " + g.cls;
    $("helloIcon").innerHTML = g.icon;
  }
  const full = tracker && tracker.me && tracker.me.name;
  // One line: "Good noon, Nahid" (last name of the user).
  $("helloName").textContent = full ? g.text + ", " + full.trim().split(/\s+/).pop() : g.text;
  $("helloName").title = full || "";
  const parts = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).split(" ");
  $("clock").replaceChildren(parts[0], ...(parts[1] ? [el("small", "", parts[1])] : []));
  $("todayDate").textContent = now.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}
renderGreeting();

// Live timers, every second
setInterval(() => {
  renderGreeting();
  if (!tracker || !tracker.tasks) return;
  const now = Date.now();
  document.querySelectorAll(".timer[data-title]").forEach((t) => {
    t.textContent = fmtClock(spentOf(tracker.tasks[t.dataset.title], now));
  });
  $("sTime").textContent = fmtDur(timeToday(now));
}, 1000);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[KEY]) {
    tracker = changes[KEY].newValue;
    renderWork();
  }
});

// ================= Add panel =================
const tasksEl = $("tasks");
const delayEl = $("delay");
const addBtn = $("add");
let saveType = "task";
const TYPE_WORDS = { task: "task", "follow-up": "follow-up", reminder: "reminder", note: "note", call: "call" };

const getLines = () => tasksEl.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

function refreshAddButton() {
  const n = getLines().length;
  $("count").innerHTML = "<b>" + n + "</b> " + (n === 1 ? "item" : "items");
  addBtn.textContent = n ? "Add " + plural(n, TYPE_WORDS[saveType]) : "Add " + TYPE_WORDS[saveType] + "s";
  addBtn.disabled = busy || !connected || n === 0;
}

function showResult(text, ok) {
  const r = $("result");
  r.textContent = text;
  r.className = "result " + (ok ? "ok" : "err");
}

$("types").addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (!chip) return;
  document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === chip));
  saveType = chip.dataset.type;
  chrome.storage.local.set({ saveType });
  refreshAddButton();
});

tasksEl.addEventListener("input", () => {
  chrome.storage.local.set({ draft: tasksEl.value });
  $("result").className = "result";
  refreshAddButton();
});
delayEl.addEventListener("change", () => chrome.storage.local.set({ delay: delayEl.value }));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "mta-progress") {
    if (planBusy) {
      $("planAdd").textContent = msg.done >= msg.total ? "Finishing..." : "Adding " + (msg.done + 1) + " of " + msg.total + "...";
      return;
    }
    $("barFill").style.width = Math.round((msg.done / msg.total) * 100) + "%";
    $("progressText").textContent = msg.done >= msg.total ? "Finishing..." : "Adding " + (msg.done + 1) + " of " + msg.total + "...";
  }
});

// addTasksInPage() lives in capture.js (shared with background.js).

addBtn.addEventListener("click", async () => {
  const tasks = getLines();
  if (!tasks.length || !connected) return;

  busy = true;
  refreshAddButton();
  addBtn.textContent = "Adding...";
  $("result").className = "result";
  $("progress").classList.add("show");
  $("barFill").style.width = "0";
  $("progressText").textContent = "Starting... keep the Mugnee 360 tab open.";

  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: addTasksInPage,
      args: [tasks, saveType, Math.max(200, parseInt(delayEl.value, 10) || 700)],
    });
    const r = res.result;
    if (r.error) {
      showResult(r.error, false);
      checkConnection();
    } else if (r.failed) {
      tasksEl.value = r.failedTasks.join("\n");
      chrome.storage.local.set({ draft: tasksEl.value });
      showResult(r.ok + " added. " + r.failed + " not confirmed and kept in the box, try again.", false);
    } else {
      tasksEl.value = "";
      chrome.storage.local.set({ draft: "" });
      showResult("Done! " + plural(r.ok, TYPE_WORDS[saveType]) + " added.", true);
    }
  } catch (e) {
    showResult("Something went wrong: " + e.message, false);
  } finally {
    busy = false;
    $("progress").classList.remove("show");
    refreshAddButton();
  }
});

// ================= Plan panel =================
// Personal plan list, saved only in this browser (chrome.storage.local).
const PLAN_KEY = "mta-plan";
let plan = [];
const selected = new Set();
let planBusy = false;

const savePlan = () => chrome.storage.local.set({ [PLAN_KEY]: plan });
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function addPlanItems(text) {
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return;
  for (const line of lines) plan.push({ id: newId(), text: line, created: Date.now(), added: false });
  savePlan();
  renderPlan();
}

function refreshPlanButton() {
  const n = selected.size;
  const btn = $("planAdd");
  if (!planBusy) btn.textContent = "Add to Mugnee";
  btn.disabled = busy || planBusy || !connected || n === 0;
  btn.title = connected ? "" : "Open Mugnee 360 in this tab first";
  const open = plan.filter((p) => !p.added);
  $("planCount").textContent = plan.length ? plural(plan.length, "item") : "";
  $("planSelInfo").textContent = n + " selected";
  $("planBar").hidden = !plan.length;
  $("planActions").hidden = !(n || planBusy);
  $("planAll").checked = open.length > 0 && open.every((p) => selected.has(p.id));
  $("planAll").disabled = !open.length;
  $("planClear").hidden = !plan.some((p) => p.added);
}

function editPlanItem(span, item) {
  const input = el("input", "plan-edit");
  input.value = item.text;
  span.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (save && v) { item.text = v; savePlan(); }
    renderPlan();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function renderPlan() {
  const list = $("planList");
  list.replaceChildren();
  if (!plan.length) {
    const empty = el("div", "plan-empty");
    const ic = el("div", "plan-empty-ic");
    ic.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="2.5"/><path d="M9 4.5V3h6v1.5M9 10h6M9 14h6M9 18h3"/></svg>';
    empty.append(ic, el("strong", "", "Plan your day"), el("span", "", "Write what you want to do. Later, pick items and add them to Mugnee as tasks."));
    list.append(empty);
    refreshPlanButton();
    return;
  }
  const box = el("div", "list plan-box");
  for (const item of plan) {
    const row = el("div", "row plan-row" + (item.added ? " is-added" : ""));
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = selected.has(item.id);
    cb.disabled = item.added;
    cb.setAttribute("aria-label", "Select " + item.text);
    cb.addEventListener("change", () => {
      if (cb.checked) selected.add(item.id); else selected.delete(item.id);
      refreshPlanButton();
    });

    const txt = el("div", "txt");
    const name = el("div", "name plan-text", item.text);
    name.title = item.added ? "" : "Double-click to edit";
    if (!item.added) name.addEventListener("dblclick", () => editPlanItem(name, item));
    txt.append(name);
    if (item.added) txt.append(el("div", "sub", "Added to Mugnee" + (item.addedAt ? " at " + fmtTime(item.addedAt) : "")));

    const del = el("button", "icon-btn");
    del.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    del.title = "Delete";
    del.setAttribute("aria-label", "Delete " + item.text);
    del.addEventListener("click", () => {
      plan = plan.filter((p) => p.id !== item.id);
      selected.delete(item.id);
      savePlan();
      renderPlan();
    });

    row.append(cb, txt, del);
    box.append(row);
  }
  list.append(box);
  refreshPlanButton();
}

// Composer grows with its text (up to ~5 lines).
function fitPlanInput() {
  const ta = $("planInput");
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 110) + "px";
}
function submitPlanInput() {
  addPlanItems($("planInput").value);
  $("planInput").value = "";
  fitPlanInput();
  $("planInput").focus();
}
$("planInput").addEventListener("input", fitPlanInput);
$("planInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitPlanInput();
  }
});
$("planSave").addEventListener("click", submitPlanInput);
$("planAll").addEventListener("change", (e) => {
  for (const p of plan) if (!p.added) (e.target.checked ? selected.add(p.id) : selected.delete(p.id));
  renderPlan();
});
$("planType").addEventListener("change", (e) => chrome.storage.local.set({ planType: e.target.value }));
$("planClear").addEventListener("click", () => {
  plan = plan.filter((p) => !p.added);
  savePlan();
  renderPlan();
});

$("planAdd").addEventListener("click", async () => {
  const items = plan.filter((p) => selected.has(p.id) && !p.added);
  if (!items.length || !connected) return;
  const type = $("planType").value;
  const r$ = $("planResult");
  r$.className = "result";
  planBusy = true;
  busy = true;
  refreshPlanButton();
  refreshAddButton();
  $("planAdd").textContent = "Starting...";

  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: addTasksInPage,
      args: [items.map((p) => p.text), type, Math.max(200, parseInt(delayEl.value, 10) || 700)],
    });
    const r = res.result;
    if (r.error) {
      r$.textContent = r.error;
      r$.className = "result err";
      checkConnection();
    } else {
      const failed = new Set(r.failedTasks);
      const now = Date.now();
      for (const p of items) {
        if (failed.has(p.text)) continue;
        p.added = true;
        p.addedAt = now;
        selected.delete(p.id);
      }
      savePlan();
      r$.textContent = r.failed
        ? r.ok + " added. " + r.failed + " not confirmed, still selected. Try again."
        : "Done! " + plural(r.ok, TYPE_WORDS[type] || "item") + " added to Mugnee.";
      r$.className = "result " + (r.failed ? "err" : "ok");
    }
  } catch (e) {
    r$.textContent = "Something went wrong: " + e.message;
    r$.className = "result err";
  } finally {
    planBusy = false;
    busy = false;
    renderPlan();
    refreshAddButton();
  }
});

// ================= Notes panel =================
// Free notes, saved only in this browser (chrome.storage.local).
const NOTES_KEY = "mta-notes";
let notes = [];
const saveNotes = () => chrome.storage.local.set({ [NOTES_KEY]: notes });

function fmtStamp(ts) {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? "Today, " + fmtTime(ts) : d.toLocaleDateString([], { day: "numeric", month: "short" }) + ", " + fmtTime(ts);
}

function addNote() {
  const text = $("noteInput").value.trim();
  if (!text) return;
  const now = Date.now();
  notes.unshift({ id: newId(), text, created: now, updated: now });
  saveNotes();
  $("noteInput").value = "";
  chrome.storage.local.set({ noteDraft: "" });
  renderNotes();
}

function renderNotes() {
  const list = $("noteList");
  list.replaceChildren();
  $("noteCount").textContent = notes.length ? plural(notes.length, "note") : "";
  if (!notes.length) {
    list.append(emptyBox("No notes yet. Write something above and save it."));
    return;
  }
  const box = el("div", "notes-box");
  for (const note of notes) box.append(noteCard(note));
  list.append(box);
}

function noteCard(note) {
  const card = el("div", "note");
  const text = el("p", "note-text", note.text);
  const meta = el("div", "note-meta");
  const stamp = el("span", "", (note.updated > note.created ? "Edited " : "") + fmtStamp(note.updated));
  const btns = el("div", "note-btns");

  // Icon buttons (no text): pencil = edit, trash = delete.
  const edit = el("button", "note-ic");
  edit.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>';
  edit.title = "Edit";
  edit.setAttribute("aria-label", "Edit note");
  edit.addEventListener("click", () => {
    const ta = el("textarea");
    ta.value = note.text;
    const save = el("button", "note-btn primary-sm", "Save");
    const cancel = el("button", "note-btn", "Cancel");
    const doSave = () => {
      const v = ta.value.trim();
      if (!v) return ta.focus();
      if (v !== note.text) { note.text = v; note.updated = Date.now(); saveNotes(); }
      renderNotes();
    };
    save.addEventListener("click", doSave);
    cancel.addEventListener("click", renderNotes);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) doSave();
      if (e.key === "Escape") renderNotes();
    });
    text.replaceWith(ta);
    btns.replaceChildren(cancel, save);
    ta.focus();
  });

  // Two-step delete: first click asks, second click deletes.
  const del = el("button", "note-ic danger");
  del.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
  del.title = "Delete";
  del.setAttribute("aria-label", "Delete note");
  let armed = null;
  del.addEventListener("click", () => {
    if (armed) {
      clearTimeout(armed);
      notes = notes.filter((n) => n.id !== note.id);
      saveNotes();
      renderNotes();
      return;
    }
    del.title = "Click again to delete";
    del.setAttribute("aria-label", "Click again to delete note");
    del.classList.add("confirm");
    armed = setTimeout(() => {
      armed = null;
      del.title = "Delete";
      del.setAttribute("aria-label", "Delete note");
      del.classList.remove("confirm");
    }, 3000);
  });

  btns.append(edit, del);
  meta.append(stamp, btns);
  card.append(text, meta);
  return card;
}

$("noteSave").addEventListener("click", addNote);
$("noteInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addNote(); }
});
$("noteInput").addEventListener("input", () => chrome.storage.local.set({ noteDraft: $("noteInput").value }));

// ================= Start =================
chrome.storage.local.get(["draft", "delay", "saveType", "panel", KEY, PLAN_KEY, "planType", NOTES_KEY, "noteDraft"], (data) => {
  notes = Array.isArray(data[NOTES_KEY]) ? data[NOTES_KEY] : [];
  if (data.noteDraft) $("noteInput").value = data.noteDraft;
  renderNotes();
  plan = Array.isArray(data[PLAN_KEY]) ? data[PLAN_KEY] : [];
  if (data.planType) $("planType").value = data.planType;
  renderPlan();
  if (data.draft) tasksEl.value = data.draft;
  if (data.delay) delayEl.value = data.delay;
  if (data.saveType) {
    saveType = data.saveType;
    document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset.type === saveType));
  }
  if (data.panel) showPanel(data.panel);
  tracker = data[KEY] || null;
  renderGreeting();
  refreshAddButton();
  renderWork();
});

checkConnection();
