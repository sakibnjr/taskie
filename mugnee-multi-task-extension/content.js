// Runs on 360.mugnee.com. Reads the user's work items from the site's own API
// (/api/work) and records when each task starts and stops, so the popup can show
// what is running, what is next and how long each task took.
// The list no longer depends on the page's HTML (Mugnee 360 redesigned My Work Plan
// on 2026-12-06 and the old `article.wp-item` markup disappeared).
(() => {
  // Already running in this page (popup injects this file again): do nothing.
  const VERSION = 9;
  if (window.__mta && window.__mta.v === VERSION) return;

  const KEY = "mta-tracker";
  const KEEP_DAYS = 14;
  const MIN_GAP_MS = 5000; // do not call the API more often than this

  const dayStr = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const todayStr = () => dayStr(new Date());
  const ts = (s) => { const n = s ? Date.parse(s) : NaN; return Number.isNaN(n) ? null : n; };
  const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase() : "");

  // Map the site's status words to the four the extension uses.
  const normStatus = (s) => {
    const v = String(s || "").toLowerCase().replace(/[\s_]+/g, "-");
    if (/^(in-progress|working|started|doing|active|running)$/.test(v)) return "in-progress";
    if (/^(todo|to-do|pending|open|new|planned|not-started|carry-forward|carried)$/.test(v)) return "todo";
    if (/^(done|completed|complete|finished|closed)$/.test(v)) return "done";
    if (/^(paused|pause|on-pause)$/.test(v)) return "paused";
    if (/^(blocked|on-hold|hold|waiting)$/.test(v)) return "blocked";
    if (/^(cancelled|canceled|cancel|dropped|removed)$/.test(v)) return "cancelled";
    return v;
  };

  let lastReason = "";
  const SCHEMA = 2; // 2 = times come from the site (runningSince / workedSeconds), 2026-12-12

  // "1h 18m worked" from the My Work Plan progress line (only when it shows today).
  const pageWorkedMs = () => {
    const day = document.querySelector('input[aria-label="Show work for date"]');
    if (day && day.value && day.value !== todayStr()) return null;
    const box = document.querySelector(".mwp-progress");
    const m = box && box.textContent.match(/(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s+worked/i);
    if (!m || (!m[1] && !m[2])) return null;
    return ((+m[1] || 0) * 60 + (+m[2] || 0)) * 60000;
  };

  const getJson = async (url) => {
    const r = await fetch(url, { credentials: "include" });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  };

  // All work items in the API answer (any nesting).
  const collectItems = (json) => {
    const out = [];
    const walk = (o) => {
      if (Array.isArray(o)) return o.forEach(walk);
      if (!o || typeof o !== "object") return;
      if (o.id && typeof o.title === "string" && o.status) { out.push(o); return; }
      Object.values(o).forEach(walk);
    };
    walk(json);
    return out;
  };

  // Which employee is "me": the employeeId that also appears in /api/me,
  // otherwise the one with the most items.
  let meCache = null;
  const findMe = async (items) => {
    const ids = [...new Set(items.map((i) => i.employeeId).filter(Boolean))];
    if (!meCache) {
      try {
        const j = await getJson("/api/me");
        const strings = new Set();
        const walk = (o) => {
          if (Array.isArray(o)) return o.forEach(walk);
          if (o && typeof o === "object") return Object.values(o).forEach(walk);
          if (typeof o === "string") strings.add(o);
        };
        walk(j);
        meCache = { strings, json: j };
      } catch (e) { meCache = { strings: new Set(), json: null }; }
    }
    if (ids.length <= 1) return ids[0] || null;
    const hit = ids.find((id) => meCache.strings.has(id));
    if (hit) return hit;
    const count = {};
    items.forEach((i) => { if (i.employeeId) count[i.employeeId] = (count[i.employeeId] || 0) + 1; });
    return ids.sort((a, b) => count[b] - count[a])[0];
  };

  const meName = () => {
    const j = meCache && meCache.json;
    if (!j) return null;
    for (const o of [j, j.user, j.employee, j.profile, j.data]) {
      if (!o || typeof o !== "object") continue;
      for (const k of ["fullName", "employeeName", "displayName", "name"]) if (typeof o[k] === "string" && o[k].trim()) return o[k].trim();
    }
    return null;
  };

  // Build today's list from the API: running and to-do items due today or earlier
  // (carried forward), blocked items, and items finished today.
  const buildList = async () => {
    let items;
    try {
      items = collectItems(await getJson("/api/work"));
    } catch (e) {
      lastReason = "Could not load your tasks from Mugnee 360. Make sure you are logged in.";
      return null;
    }
    const me = await findMe(items);
    const today = todayStr();
    const mine = items.filter((i) => !me || !i.employeeId || i.employeeId === me);
    const list = [];
    for (const i of mine) {
      let status = normStatus(i.status);
      // Mugnee 360 (Dec 2026) keeps a paused task "in-progress"; only runningSince says it is running now.
      const runningSince = ts(i.runningSince);
      if ("runningSince" in i) {
        if (status === "in-progress" && !runningSince) status = "paused";
        else if (status === "paused" && runningSince) status = "in-progress";
      }
      const due = String(i.dueDate || "").slice(0, 10);
      const doneAt = ts(i.doneAt);
      let keep = false;
      if (status === "in-progress" || status === "blocked" || status === "paused") keep = true;
      else if (status === "todo") keep = !due || due <= today;
      else if (status === "done") keep = doneAt ? dayStr(new Date(doneAt)) === today : due === today;
      if (!keep) continue;
      list.push({
        id: i.id,
        title: i.title.trim(),
        status,
        priority: cap(i.priority),
        // Possible start times (first start, last resume, last change); the right one is picked per session.
        starts: [ts(i.resumedAt), ts(i.startedAt), ts(i.updatedAt)].filter(Boolean),
        pausedAt: ts(i.pausedAt),
        runningSince,
        startedAt: ts(i.startedAt),
        worked: typeof i.workedSeconds === "number" ? i.workedSeconds * 1000 : null,
        doneAt,
        updatedAt: ts(i.updatedAt),
        createdAt: ts(i.createdAt),
        employeeName: i.employeeName || null,
        reason: i.blockedReason || null,
      });
    }
    // Stable order: running, to-do (oldest first), blocked, done.
    const rank = { "in-progress": 0, paused: 1, todo: 2, blocked: 3, done: 4 };
    list.sort((a, b) => (rank[a.status] - rank[b.status]) || ((a.createdAt || 0) - (b.createdAt || 0)));
    lastReason = "";
    return list;
  };

  let lastRun = 0;
  let inFlight = null;
  const sync = async (force) => {
    if (!force && Date.now() - lastRun < MIN_GAP_MS) return "ok";
    if (inFlight) return inFlight;
    inFlight = (async () => {
      lastRun = Date.now();
      const list = await buildList();
      if (!list) return lastReason;

      const t0 = Date.now();
      const data = (await chrome.storage.local.get(KEY))[KEY] || { tasks: {} };
      data.tasks = data.tasks || {};
      if (data.schema !== SCHEMA) {
        // Old timers were guessed from the previous site version and are wrong: start clean.
        for (const rec of Object.values(data.tasks)) { rec.sessions = []; rec.running = null; }
        data.schema = SCHEMA;
      }
      const seenTitles = new Set();

      for (const t of list) {
        seenTitles.add(t.title);
        const rec = data.tasks[t.title] || (data.tasks[t.title] = { sessions: [], running: null, status: null });
        const lastEnd = rec.sessions.length ? rec.sessions[rec.sessions.length - 1][1] : 0;

        if (t.worked !== null) rec.worked = t.worked; else delete rec.worked;
        rec.started = t.startedAt || null;

        if (t.status === "in-progress" && t.runningSince) {
          // Exact start of the current run, from the site.
          if (rec.running && rec.running !== t.runningSince) {
            // Paused and resumed between two reads: close the old run where it was paused.
            const end = t.pausedAt && t.pausedAt > rec.running && t.pausedAt <= t.runningSince ? t.pausedAt : t.runningSince;
            if (end > rec.running) rec.sessions.push([rec.running, end]);
          }
          rec.running = Math.min(t.runningSince, t0);
          rec.approx = false;
        } else if (t.status === "in-progress") {
          // Session start from the site: the earliest of startedAt / resumedAt / updatedAt
          // that is after the previous session ended (after a pause, that is the resume time).
          const valid = t.starts.filter((x) => x <= t0 && x >= lastEnd);
          const start = valid.length ? Math.min(...valid) : null;
          if (!rec.running) rec.running = start || t0;
          else if (start && start < rec.running) rec.running = start;
          rec.approx = !start && rec.status === null;
        } else if (rec.running) {
          let end = t0;
          const apiEnd = t.status === "done" ? t.doneAt || t.updatedAt : t.status === "paused" ? t.pausedAt || t.updatedAt : t.updatedAt;
          if (apiEnd && apiEnd >= rec.running && apiEnd <= t0) end = apiEnd;
          rec.sessions.push([rec.running, end]);
          rec.running = null;
          rec.approx = false;
        }
        rec.doneAt = t.status === "done" ? (t.doneAt || rec.doneAt || t0) : null;
        rec.status = t.status;
        rec.seen = t0;
      }

      // A task that is no longer in today's list cannot still be running:
      // close its session where it was last seen (fixes timers left open overnight).
      for (const [title, rec] of Object.entries(data.tasks)) {
        if (seenTitles.has(title) || !rec.running) continue;
        const end = Math.max(rec.running, Math.min(rec.seen || t0, t0));
        rec.sessions.push([rec.running, end]);
        rec.running = null;
        if (rec.status === "in-progress") rec.status = "gone";
      }

      // Forget tasks not seen for a while.
      const limit = t0 - KEEP_DAYS * 864e5;
      for (const [title, rec] of Object.entries(data.tasks)) if ((rec.seen || 0) < limit) delete data.tasks[title];

      const myName = (list.find((t) => t.employeeName) || {}).employeeName || meName();
      if (myName) data.me = { name: myName };

      data.list = list.map(({ title, status, priority, reason }) => ({ title, status, priority, reason }));
      data.updatedAt = t0;
      const pw = pageWorkedMs();
      if (pw !== null) data.today = { ms: pw, at: t0, day: todayStr(), running: list.some((t) => t.status === "in-progress") };
      data.apiOk = true;
      await chrome.storage.local.set({ [KEY]: data });
      return "ok";
    })().finally(() => { inFlight = null; });
    return inFlight;
  };

  // The popup calls this to read the data right away.
  window.__mta = { v: VERSION, sync: () => sync(true) };

  // Re-read soon after the page changes (a task was started or finished there),
  // and every 30 s anyway.
  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => sync().catch(() => {}), 1500);
  };
  // Ignore the page's own ticking clocks, or the API would be read every few seconds.
  const isTick = (m) => {
    const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    return !!(n && n.closest && n.closest(".mwl-clock, time, [class*='clock'], [class*='timer']"));
  };
  new MutationObserver((muts) => { if (!muts.every(isTick)) schedule(); })
    .observe(document.body, { childList: true, subtree: true, characterData: true });
  setInterval(() => sync(true).catch(() => {}), 30000);
  sync(true).catch(() => {});

  // Heartbeat: tells the background worker that Mugnee 360 is open and the data is fresh,
  // so reminders are only shown when they can be trusted.
  const beat = () => { try { chrome.storage.local.set({ "mta-heartbeat": Date.now() }).catch(() => {}); } catch (e) {} };
  beat();
  setInterval(beat, 60000);
})();
