// Floating task window (Chrome Document Picture-in-Picture).
// This pinned extension tab opens an always-on-top mini window and keeps it updated
// from the task data that content.js stores in chrome.storage.local.

const KEY = "mta-tracker";
const RED = "#d7263d";

let tracker = null;
let pipWin = null;
let expanded = false; // floating window shows the task list under the bar

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, "0");
function spentOf(rec, now) {
  if (!rec) return 0;
  // Mugnee 360 reports the worked time itself: workedSeconds + the current run (runningSince).
  if (typeof rec.worked === "number") return rec.worked + (rec.running ? Math.max(0, now - rec.running) : 0);
  let t = (rec.sessions || []).reduce((s, [a, b]) => s + (b - a), 0);
  if (rec.running) t += now - rec.running;
  return t;
}
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return (h ? h + ":" + pad(m) : m) + ":" + pad(s % 60);
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const ICON = {
  check: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  bars: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.3"/><rect x="14" y="5" width="4" height="14" rx="1.3"/></svg>',
  barsSm: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.3"/><rect x="14" y="5" width="4" height="14" rx="1.3"/></svg>',
  down: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  checkSm: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  playSm: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>',
  play: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>',
};

// Styles for the bar (used in the floating window and in the preview).
const BAR_CSS = `
  .mb { display: flex; align-items: center; gap: 12px; height: 64px; padding: 0 10px 0 14px; border-radius: 16px; background: #fff; border: 1px solid rgba(17,17,17,.08); font: 13px/1.35 "Segoe UI Variable Text", "Segoe UI", Arial, sans-serif; color: #1d1d1f; box-sizing: border-box; }
  .mb-dot { width: 9px; height: 9px; flex: none; border-radius: 50%; background: ${RED}; box-shadow: 0 0 0 4px rgba(215,38,61,.14); }
  .mb-dot.idle { background: #c7c7cc; box-shadow: none; }
  .mb-txt { flex: 1; min-width: 0; }
  .mb-title { font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mb-sub { margin-top: 1px; font-size: 11.5px; color: rgba(29,29,31,.55); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mb-time { flex: none; font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -.01em; }
  .mb-btn { width: 40px; height: 40px; flex: none; border: 0; border-radius: 12px; display: grid; place-items: center; color: #fff; background: ${RED}; cursor: pointer; }
  .mb-btn:hover { background: #b81f33; }
  .mb-btn.dark { background: #1d1d1f; }
  .mb-btn.dark:hover { background: #000; }
  .mb-btn.light { background: #f4f4f5; color: #1d1d1f; }
  .mb-btn.light:hover { background: #ebebed; }
  .mb-btn:disabled { opacity: .5; cursor: default; }
  .mb-tog { width: 28px; height: 28px; flex: none; border: 0; border-radius: 8px; display: grid; place-items: center; background: #f4f4f5; color: rgba(29,29,31,.6); cursor: pointer; transition: transform .2s ease; }
  .mb-tog:hover { color: #1d1d1f; background: #ebebed; }
  .mb-tog.is-open svg { transform: rotate(180deg); }
  .mp { margin-top: 8px; padding: 6px 6px 6px 14px; border-radius: 16px; background: #fff; border: 1px solid rgba(17,17,17,.08); font: 13px/1.35 "Segoe UI Variable Text", "Segoe UI", Arial, sans-serif; color: #1d1d1f; box-sizing: border-box; max-height: 300px; overflow-y: auto; }
  .mp-h { display: flex; justify-content: space-between; margin: 6px 4px 2px 0; font-size: 11px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; color: rgba(29,29,31,.42); }
  .mp-row { display: flex; align-items: center; gap: 10px; padding: 7px 0; }
  .mp-row + .mp-row { border-top: 1px solid rgba(17,17,17,.06); }
  .mp-name { flex: 1; min-width: 0; font-size: 12.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mp-time { font-size: 12.5px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .mp-btn { width: 30px; height: 30px; flex: none; border: 0; border-radius: 9px; display: grid; place-items: center; cursor: pointer; background: #f4f4f5; color: ${RED}; }
  .mp-btn:hover { background: ${RED}; color: #fff; }
  .mp-btn:disabled { opacity: .5; cursor: default; }
  .mp-empty { padding: 8px 0; font-size: 12.5px; color: rgba(29,29,31,.5); }
`;

// Ask the background worker to click Done / Start on the Mugnee 360 page.
function act(title, label, btn) {
  btn.disabled = true;
  chrome.runtime.sendMessage({ type: "mta-action", title, label }, () => {
    void chrome.runtime.lastError;
    setTimeout(() => { btn.disabled = false; }, 1500);
  });
}

// Build the bar into `root` (inside document `doc`).
function renderBar(doc, root) {
  const now = Date.now();
  const list = (tracker && tracker.list) || [];
  const recs = (tracker && tracker.tasks) || {};
  const running = list.filter((t) => t.status === "in-progress")
    .sort((a, b) => (((recs[b.title] || {}).running) || 0) - (((recs[a.title] || {}).running) || 0));
  const todo = list.filter((t) => t.status === "todo");
  const paused = list.filter((t) => t.status === "paused");

  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const bar = el("div", "mb");

  if (running.length) {
    const t = running[0], rec = recs[t.title];
    const txt = el("div", "mb-txt");
    const title = el("div", "mb-title", t.title);
    title.title = t.title;
    const bits = [];
    if (rec && rec.running) bits.push("Started " + fmtTime(rec.started || rec.running));
    if (running.length > 1) bits.push("+" + (running.length - 1) + " more running");
    txt.append(title, el("div", "mb-sub", bits.join(" · ")));
    const time = el("div", "mb-time", fmtClock(spentOf(rec, now)));
    time.dataset.title = t.title;
    const pz = el("button", "mb-btn light");
    pz.innerHTML = ICON.bars;
    pz.title = "Pause";
    pz.addEventListener("click", () => act(t.title, "Pause", pz));
    const btn = el("button", "mb-btn");
    btn.innerHTML = ICON.check;
    btn.title = "Mark as done";
    btn.addEventListener("click", () => act(t.title, "Done", btn));
    bar.append(el("span", "mb-dot"), txt, time, pz, btn);
  } else {
    const txt = el("div", "mb-txt");
    // A paused task comes first (resume it), otherwise the next one.
    const pick = paused[0] || todo[0];
    txt.append(el("div", "mb-title", tracker ? (paused.length ? "Paused" : "No task running") : "Open Mugnee 360 to load tasks"),
      el("div", "mb-sub", pick ? (paused.length ? "" : "Next: ") + pick.title : tracker ? "Nothing left for today" : ""));
    bar.append(el("span", "mb-dot idle"), txt);
    if (pick) {
      const btn = el("button", "mb-btn dark");
      btn.innerHTML = ICON.play;
      btn.title = (paused.length ? "Resume " : "Start ") + pick.title;
      btn.addEventListener("click", () => act(pick.title, "Start", btn));
      bar.append(btn);
    }
  }
  // expand / collapse toggle
  const tog = el("button", "mb-tog" + (expanded ? " is-open" : ""));
  tog.innerHTML = ICON.down;
  tog.title = expanded ? "Hide task list" : "Show next tasks";
  tog.setAttribute("aria-expanded", String(expanded));
  tog.addEventListener("click", toggleExpanded);
  bar.append(tog);

  const parts = [bar];
  if (expanded) {
    const panel = el("div", "mp");
    const row = (name, right, btn) => { const r = el("div", "mp-row"); const n = el("div", "mp-name", name); n.title = name; r.append(n); if (right) r.append(right); if (btn) r.append(btn); return r; };
    const small = (icon, title, label, tip) => { const b = el("button", "mp-btn"); b.innerHTML = ICON[icon]; b.title = tip; b.addEventListener("click", () => act(title, label, b)); return b; };

    if (running.length > 1) {
      panel.append(el("div", "mp-h", "Also running"));
      for (const t of running.slice(1)) {
        const tm = el("span", "mb-time mp-time", fmtClock(spentOf(recs[t.title], now)));
        tm.dataset.title = t.title;
        const r = row(t.title, tm, small("barsSm", t.title, "Pause", "Pause"));
        r.append(small("checkSm", t.title, "Done", "Mark as done"));
        panel.append(r);
      }
    }
    if (paused.length) {
      panel.append(el("div", "mp-h", "Paused"));
      paused.forEach((t) => panel.append(row(t.title, null, small("playSm", t.title, "Start", "Resume " + t.title))));
    }
    const h = el("div", "mp-h");
    h.append(el("span", "", "Up next"), el("span", "", todo.length ? todo.length + " left" : ""));
    panel.append(h);
    if (!todo.length) panel.append(el("div", "mp-empty", "No tasks left for today."));
    todo.forEach((t) => panel.append(row(t.title, null, small("playSm", t.title, "Start", "Start " + t.title))));
    parts.push(panel);
  }
  root.replaceChildren(...parts);
}

// Fit the floating window to its content (allowed right after a click).
function fitPip() {
  if (!pipWin || pipWin.closed) return;
  const d = pipWin.document;
  const content = d.body.scrollHeight;
  const chrome = pipWin.outerHeight - pipWin.innerHeight;
  try { pipWin.resizeTo(pipWin.outerWidth, Math.min(content + chrome, 460)); } catch (e) {}
}

function toggleExpanded() {
  expanded = !expanded;
  chrome.storage.local.set({ "mta-mini-expanded": expanded });
  renderAll();
  fitPip();
}

function renderAll() {
  renderBar(document, document.getElementById("preview"));
  if (pipWin && !pipWin.closed) renderBar(pipWin.document, pipWin.document.getElementById("root"));
}

// Live timer every second (only the numbers change).
setInterval(() => {
  const now = Date.now();
  const recs = (tracker && tracker.tasks) || {};
  const docs = [document];
  if (pipWin && !pipWin.closed) docs.push(pipWin.document);
  for (const d of docs) d.querySelectorAll(".mb-time[data-title]").forEach((e) => { e.textContent = fmtClock(spentOf(recs[e.dataset.title], now)); });
}, 1000);

// ---------- floating window ----------
async function openPip() {
  const status = document.getElementById("status");
  if (!("documentPictureInPicture" in window)) {
    status.className = "status err";
    status.textContent = "This Chrome version does not support floating windows. Please update Chrome.";
    return;
  }
  try {
    pipWin = await documentPictureInPicture.requestWindow({ width: 380, height: 84 });
    const d = pipWin.document;
    d.title = "Taskie";
    const style = d.createElement("style");
    style.textContent = BAR_CSS + "html,body{margin:0;background:#f6f6f7;} body{padding:10px;}";
    d.head.append(style);
    const root = d.createElement("div");
    root.id = "root";
    d.body.append(root);
    renderAll();
    if (expanded) setTimeout(fitPip, 50);
    status.className = "status";
    status.textContent = "Floating window is open. Drag it where you like.";
    document.getElementById("openPip").disabled = true;
    pipWin.addEventListener("pagehide", () => {
      pipWin = null;
      document.getElementById("openPip").disabled = false;
      status.textContent = "";
    });
  } catch (e) {
    status.className = "status err";
    status.textContent = "Could not open the floating window: " + e.message;
  }
}
document.getElementById("openPip").addEventListener("click", openPip);

// ---------- data ----------
const previewStyle = document.createElement("style");
previewStyle.textContent = BAR_CSS;
document.head.append(previewStyle);

chrome.storage.local.get([KEY, "mta-mini-expanded"], (d) => { tracker = d[KEY] || null; expanded = !!d["mta-mini-expanded"]; renderAll(); });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && ch[KEY]) { tracker = ch[KEY].newValue; renderAll(); }
});
