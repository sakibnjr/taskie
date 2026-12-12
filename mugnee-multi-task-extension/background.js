// Background service worker: toolbar badge, reminder notifications and the right-click "Add to Mugnee 360" menu.
importScripts("capture.js"); // addTasksInPage()
// Reads the task data that content.js stores in chrome.storage.local.

const KEY = "mta-tracker";      // task list + time sessions (written by content.js)
const HEARTBEAT = "mta-heartbeat"; // content.js writes Date.now() every minute while Mugnee 360 is open
const STATE = "mta-bg";          // this worker's own memory (what was already notified, snooze)
const SITE = "https://360.mugnee.com/";

const LONG_MS = 2 * 3600e3;      // remind when one task has run for 2 hours (then every extra hour)
const IDLE_MS = 15 * 60e3;       // remind when nothing has been running for 15 minutes
const IDLE_REPEAT_MS = 30 * 60e3; // ...and again every 30 minutes
const FRESH_MS = 3 * 60e3;       // only trust data seen in the last 3 minutes (Mugnee 360 tab open)
const WORK_START = 9;            // idle reminders only between 9:00
const WORK_END = 19;             // and 19:00

const RED = "#D7263D";
const INK = "#1d1d1f";

// ---------- helpers ----------
function spentOf(rec, now) {
  if (!rec) return 0;
  // Mugnee 360 reports the worked time itself: workedSeconds + the current run (runningSince).
  if (typeof rec.worked === "number") return rec.worked + (rec.running ? Math.max(0, now - rec.running) : 0);
  let t = (rec.sessions || []).reduce((s, [a, b]) => s + (b - a), 0);
  if (rec.running) t += now - rec.running;
  return t;
}

function badgeTime(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return m + "m";
  return Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0");
}

function longTime(ms) {
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  return h ? h + "h " + String(m % 60).padStart(2, "0") + "m" : m + "m";
}

async function findMugneeTab() {
  const tabs = await chrome.tabs.query({ url: SITE + "*" });
  return tabs.find((t) => !t.discarded) || tabs[0] || null;
}

async function openMugnee() {
  const tab = await findMugneeTab();
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: SITE });
  }
}

// Click a task's own button (Start / Done) on the Mugnee 360 page.
async function clickTaskButton(title, label) {
  const tab = await findMugneeTab();
  if (!tab) return openMugnee();
  if (tab.discarded) await chrome.tabs.reload(tab.id);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: clickTaskInPage, // shared, in capture.js
    args: [title, label],
  });
  if (!res || res.result !== "ok") openMugnee(); // could not click: let the user do it on the page
}

function notify(id, title, message, buttons) {
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title,
    message,
    ...(buttons.length ? { buttons: buttons.map((t) => ({ title: t })) } : {}),
    priority: 1,
    requireInteraction: false,
  });
}

// ---------- main check (runs every 30 s and whenever task data changes) ----------
async function tick() {
  const now = Date.now();
  const data = await chrome.storage.local.get([KEY, HEARTBEAT, STATE]);
  const tracker = data[KEY];
  const st = data[STATE] || {};
  const list = (tracker && tracker.list) || [];
  const recs = (tracker && tracker.tasks) || {};
  // Most recently started first (same order as the popup's Current tasks card).
  const running = list.filter((t) => t.status === "in-progress")
    .sort((a, b) => (((recs[b.title] || {}).running) || 0) - (((recs[a.title] || {}).running) || 0));
  const todo = list.filter((t) => t.status === "todo");
  const paused = list.filter((t) => t.status === "paused");
  const left = todo.length + paused.length;

  // ----- 1. Badge -----
  if (running.length) {
    const r = running[0];
    const ms = spentOf(recs[r.title], now);
    chrome.action.setBadgeText({ text: badgeTime(ms) });
    chrome.action.setBadgeBackgroundColor({ color: RED });
    chrome.action.setTitle({ title: "Taskie · Running: " + r.title + " (" + longTime(ms) + ")" });
  } else if (left) {
    chrome.action.setBadgeText({ text: String(left) });
    chrome.action.setBadgeBackgroundColor({ color: INK });
    chrome.action.setTitle({ title: "Taskie · " + left + " task(s) left today" + (paused.length ? " · Paused: " + paused[0].title : " · Next: " + todo[0].title) });
  } else {
    chrome.action.setBadgeText({ text: "" });
    chrome.action.setTitle({ title: "Taskie" });
  }
  if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: "#ffffff" });

  // ----- 2. Reminders (only with fresh data, so a closed Mugnee tab never causes wrong alerts) -----
  const lastSeen = Math.max(data[HEARTBEAT] || 0, (tracker && tracker.updatedAt) || 0);
  const fresh = now - lastSeen < FRESH_MS;
  const snoozed = (st.snoozeUntil || 0) > now;

  if (!fresh) {
    st.noRunSince = null; // restart the idle count when data comes back
  } else if (running.length) {
    st.noRunSince = null;
    const r = running[0];
    const rec = recs[r.title];
    const sessionMs = rec && rec.running ? now - rec.running : 0;
    const key = r.title + "|" + (rec && rec.running);
    const hours = Math.floor(sessionMs / 3600e3);
    if (sessionMs >= LONG_MS && !snoozed && (st.longKey !== key || (st.longHours || 0) < hours)) {
      st.longKey = key;
      st.longHours = hours;
      st.notif = { kind: "long", title: r.title };
      notify("mta-long", "Still working on this?",
        r.title + " has been running for " + longTime(sessionMs) + ". Take a short break, or mark it done.",
        ["Mark as done", "Snooze 1 hour"]);
    }
  } else if (left) {
    if (!st.noRunSince) st.noRunSince = now;
    const h = new Date(now).getHours();
    if (now - st.noRunSince >= IDLE_MS && h >= WORK_START && h < WORK_END && !snoozed &&
        now - (st.lastIdle || 0) >= IDLE_REPEAT_MS) {
      st.lastIdle = now;
      // A paused task comes first: offer to resume it, otherwise start the next one.
      const pick = paused[0] || todo[0];
      st.notif = { kind: paused.length ? "resume" : "idle", title: pick.title };
      notify("mta-idle", "No task is running",
        paused.length ? "Paused: " + pick.title + ". Resume it so your time is tracked." : "Next up: " + pick.title + ". Start it so your time is tracked.",
        [paused.length ? "Resume task" : "Start next task", "Snooze 1 hour"]);
    }
  } else {
    st.noRunSince = null; // nothing left to do today
  }

  await chrome.storage.local.set({ [STATE]: st });
}

// ---------- right-click: add selected text to Mugnee 360 ----------
const MENU_TYPES = [["task", "Task"], ["follow-up", "Follow-up"], ["reminder", "Reminder"], ["note", "Daily note"], ["call", "Call"]];

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "mta-root", title: "Add to Mugnee 360", contexts: ["selection"] });
    for (const [id, label] of MENU_TYPES) {
      chrome.contextMenus.create({ id: "mta-add:" + id, parentId: "mta-root", title: "as " + label, contexts: ["selection"] });
    }
  });
}

// Get a Mugnee 360 tab on My Workspace, opening one in the background if needed.
async function getWorkspaceTab() {
  let tab = await findMugneeTab();
  if (!tab) {
    tab = await chrome.tabs.create({ url: SITE, active: false });
  } else if (tab.discarded) {
    await chrome.tabs.reload(tab.id);
  } else if (new URL(tab.url).pathname !== "/") {
    await chrome.tabs.update(tab.id, { url: SITE });
  }
  for (let i = 0; i < 40; i++) {           // wait up to ~20 s for the page to load
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    if (!t) return null;
    if (t.status === "complete") return t;
    await new Promise((r) => setTimeout(r, 500));
  }
  return tab;
}

// Split a selection into separate items: one per line, without list numbers or bullets.
function splitSelection(text) {
  return String(text || "")
    .split(/\r?\n|\u2028|\u2029/)
    .map((l) => l.replace(/^\s*(?:[-*\u2022\u25AA\u25E6\u2013]|\(?\d{1,3}[.)])\s+/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((l) => l.slice(0, 8000));
}

async function addSelection(items, type) {
  const label = (MENU_TYPES.find(([id]) => id === type) || [, "Task"])[1];
  if (!items.length) return;
  const preview = items.length === 1
    ? (items[0].length > 90 ? items[0].slice(0, 88) + "\u2026" : items[0])
    : items.slice(0, 4).map((t) => "\u2022 " + (t.length > 60 ? t.slice(0, 58) + "\u2026" : t)).join("\n") + (items.length > 4 ? "\n+" + (items.length - 4) + " more" : "");
  try {
    const tab = await getWorkspaceTab();
    if (!tab) throw new Error("Could not open Mugnee 360.");
    // The page builds itself after loading, so try a few times until the capture box exists.
    let r = null;
    for (let i = 0; i < 8; i++) {
      const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: addTasksInPage, args: [items, type, 500] });
      r = res && res.result;
      if (r && !r.error) break;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
    if (r && !r.error && r.ok === items.length) {
      notify("mta-added", items.length === 1 ? "Added to Mugnee 360 as " + label : "Added " + items.length + " items to Mugnee 360 as " + label, preview, []);
    } else if (r && !r.error && r.ok > 0) {
      notify("mta-add-failed", "Added " + r.ok + " of " + items.length + " items", "Not confirmed: " + r.failedTasks.join(", "), []);
    } else {
      notify("mta-add-failed", "Could not add to Mugnee 360", (r && r.error) || "Open My Workspace (log in if needed) and try again.", []);
    }
  } catch (e) {
    notify("mta-add-failed", "Could not add to Mugnee 360", e.message, []);
  }
}

// Chrome's info.selectionText joins lines with spaces, so read the selection from the page
// itself (keeps line breaks). Falls back to selectionText where the page can't be read.
async function readSelection(info, tab) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [info.frameId || 0] },
      func: () => String(window.getSelection ? window.getSelection() : ""),
    });
    if (res && typeof res.result === "string" && res.result.trim()) return res.result;
  } catch (e) { /* e.g. chrome:// pages or PDFs */ }
  return info.selectionText || "";
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = String(info.menuItemId);
  if (!id.startsWith("mta-add:")) return;
  const text = tab ? await readSelection(info, tab) : info.selectionText;
  addSelection(splitSelection(text), id.slice(8));
});

// ---------- messages from the floating window (mini.js) ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "mta-action" && msg.title && (msg.label === "Done" || msg.label === "Start" || msg.label === "Pause")) {
    clickTaskButton(msg.title, msg.label).finally(() => sendResponse({ ok: true }));
    return true; // keep the channel open for the async reply
  }
});

// ---------- events ----------
chrome.runtime.onInstalled.addListener(() => { chrome.alarms.create("tick", { periodInMinutes: 0.5 }); createMenus(); });
chrome.runtime.onStartup.addListener(() => { chrome.alarms.create("tick", { periodInMinutes: 0.5 }); createMenus(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "tick") tick(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes[KEY] || changes[HEARTBEAT])) tick();
});

chrome.notifications.onButtonClicked.addListener(async (id, index) => {
  chrome.notifications.clear(id);
  const st = (await chrome.storage.local.get(STATE))[STATE] || {};
  if (index === 1) {
    st.snoozeUntil = Date.now() + 3600e3;
    await chrome.storage.local.set({ [STATE]: st });
    return;
  }
  const n = st.notif;
  if (!n) return openMugnee();
  await clickTaskButton(n.title, n.kind === "long" ? "Done" : "Start");
});

chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  openMugnee();
});

tick();
