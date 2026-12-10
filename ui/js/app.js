/* Boot and everything global: the poll loop, plans from preview(), external tools and their downloads, the update
   check, toasts, files dragged over the window, global shortcuts, the native title bar's colors, and the interfaces
   other code relies on: window.App (for the sheets), window.__ui (for dev tools) and window.onFilesAdded (Python). */
'use strict';
(() => {
  const M = Model;
  const S = M.S;
  const subs = new Set();

  // Icons in the static markup are written once, from icons.js.
  U.$$('[data-icon]').forEach((n) => { n.outerHTML = Icons[n.dataset.icon]; });

  // ── toasts: a ticket that rises from behind the bottom bar ────────────────
  const toastEl = U.$('#toast');
  let toastShown = false;
  let toastTimer = 0;
  const toastRise = Motion.value(0).on((p) => {
    toastEl.style.opacity = Math.min(1, p * 1.4);
    toastEl.style.transform = p < 1 ? `translateY(${(1 - p) * 14}px)` : '';
  });

  /** Shows a toast. opts: { icon, action: {label, run} }. A new toast replaces the text in place with a 1 px nudge. */
  function toast(text, opts = {}) {
    const { icon = 'check', action } = opts;
    toastEl.innerHTML = `${Icons[icon] || ''}<span class="msg"></span>${action ? `<button class="key small">${U.esc(action.label)}</button>` : ''}`;
    toastEl.querySelector('.msg').textContent = text;
    if (action) toastEl.querySelector('button').onclick = () => { hideToast(); action.run(); };
    toastEl.classList.add('on');
    toastEl.classList.toggle('above', !!window.Sheets?.isOpen?.());   // over a sheet, not behind the bar
    if (toastShown && !Motion.reduced) toastRise.follow(0.93, 0).to(1, 'toast');
    else toastRise.to(1, { preset: 'toast', essential: true });
    toastShown = true;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, action ? 4000 : 2600);
  }
  function hideToast() {
    toastShown = false;
    toastEl.classList.remove('on');
    toastRise.to(0, { preset: 'toast', essential: true });
  }

  // ── polling ───────────────────────────────────────────────────────────────
  const sameIds = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const sameSet = (a, b) => a.length === b.length && new Set(a).size === new Set([...a, ...b]).size;

  function apply(snap) {
    const changed = [];
    let replan = false;
    for (const j of snap.jobs) {
      const prev = S.jobs.get(j.id);
      if (!prev || prev.status !== j.status || prev.task !== j.task || JSON.stringify(prev.trim) !== JSON.stringify(j.trim)) replan = true;
      S.jobs.set(j.id, j);
      changed.push(j);
    }
    let ids = snap.ids;
    const pending = S.pendingOrder;
    if (pending) {
      // Our own reorder may not have reached the backend yet: keep the order the user just made.
      if (sameIds(ids, pending.ids) || Date.now() > pending.until || !sameSet(ids, pending.ids)) S.pendingOrder = null;
      else ids = S.order;
    }
    const orderChanged = !sameIds(ids, S.order);
    if (orderChanged) {
      const keep = new Set(ids);
      for (const id of [...S.jobs.keys()]) if (!keep.has(id)) S.jobs.delete(id);
      S.order = [...ids];
      replan = true;
    }
    S.rev = snap.rev;
    const fetchChanged = JSON.stringify(snap.fetch) !== JSON.stringify(S.fetch);
    if (snap.fetch) S.fetch = snap.fetch;
    if (snap.tools_rev !== S.toolsRev && toolsAsking !== snap.tools_rev) refreshTools(snap.tools_rev);
    if (changed.length || orderChanged || fetchChanged) {
      render({ changed: changed.map((j) => j.id), orderChanged, all: fetchChanged, panel: replan || fetchChanged });
    }
    if (changed.length || orderChanged) subs.forEach((fn) => fn(changed));
    if (replan) schedulePreview();
  }

  /** Re-derive the screen. The settings plate only re-syncs when something it shows could have changed. */
  function render({ changed = [], orderChanged = false, all = false, panel = true } = {}) {
    Queue.sync({ changed, orderChanged, all });
    Bar.update();
    Empty.update();
    if (panel) Panel.sync();
  }

  async function poll() {
    apply(await S.api.poll(S.rev));
  }
  /** A poll now, outside the loop (after Convert, so the key stays down until the files show as queued). */
  const pollNow = () => poll().catch((e) => console.error(e));

  async function loop() {
    try { await poll(); } catch (e) { console.error(e); }
    const busy = S.fetch.active || M.jobs().some((j) => M.ACTIVE.has(j.status) || j.status === 'probing');
    setTimeout(loop, busy ? 250 : 800);
  }

  // ── plans: summaries, estimates and problems for the current settings ────
  let planSeq = 0;
  async function replan() {
    const seq = ++planSeq;
    let fresh;
    try { fresh = await S.api.preview(); } catch (e) { console.error(e); if (seq === planSeq) setTimeout(schedulePreview, 2000); return; }
    if (seq !== planSeq || !fresh) return;       // a newer request is on its way
    // preview() skips queued and running jobs; they keep the plan they were started with.
    const plans = {};
    for (const id of S.order) {
      const st = S.jobs.get(id)?.status;
      if (fresh[id]) plans[id] = fresh[id];
      else if (S.plans[id] && (st === 'queued' || st === 'running')) plans[id] = S.plans[id];
    }
    S.plans = plans;
    render({ all: true });
  }
  const schedulePreview = U.debounce(replan, 120);

  function settingsChanged() {
    schedulePreview();
    render({ all: true, panel: false });
  }

  // ── external tools ────────────────────────────────────────────────────────
  function applyTools(info) {
    S.caps = info.caps || {};
    S.missing = info.missing || [];
    S.sources = info.sources || {};
    S.toolsRev = info.tools_rev;
  }

  // tools_rev is stored only once tools_info() has answered, so a failed call is retried on the next poll.
  let toolsAsking = null;
  async function refreshTools(rev) {
    const hadFfmpeg = !S.missing.includes('ffmpeg');
    toolsAsking = rev;
    let info;
    try { info = await S.api.tools_info(); } catch (e) { console.error(e); return; } finally { toolsAsking = null; }
    applyTools({ tools_rev: rev, ...info });
    if (!hadFfmpeg && !S.missing.includes('ffmpeg')) toast('All set. Drop some files in.');
    render({ all: true });
    schedulePreview();
  }

  async function fetchTools(names) {
    S.fetchAsked = names;
    if (await M.call('fetch_tools', names)) {
      S.fetch = { active: names[0], done: 0, total: 0, error: null, failed: null, queue: [...names] };
      render({ all: true });
    }
  }

  // ── adding files ──────────────────────────────────────────────────────────
  let picking = false;
  async function pick(fn) {
    if (picking || Empty.setup) return;
    picking = true;
    try { window.onFilesAdded(await fn()); } finally { picking = false; }
  }
  const addFiles = () => pick(() => M.call('pick_files'));
  const addFolder = () => pick(() => M.call('pick_folder'));

  /** Python calls this after a drop, a "Send to" or a file picker, with add_paths()'s result. */
  window.onFilesAdded = (r) => {
    if (!r) return;
    if (r.needs_ffmpeg) { toast('Download ffmpeg first, with the key in the middle of the window.', { icon: 'alert' }); return; }
    if (r.added) toast(`Added ${U.plural(r.added, 'file')}` + (r.skipped ? `. Skipped ${r.skipped} that aren’t media or are already listed.` : ''));
    else if (r.skipped) toast('Nothing added. Those aren’t media files, or they’re already in the list.', { icon: 'alert' });
  };

  // ── files dragged over the window (Python collects the paths on drop) ────
  // The empty bed fills its footprints; a list grows an empty footprint at its end. Both say how many are coming when
  // the drag can tell: a folder (or a file type Windows doesn't name) can't be counted before the drop.
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  function dropText(e) {
    const items = [...(e.dataTransfer?.items || [])].filter((i) => i.kind === 'file');
    return items.length && items.every((i) => i.type) ? `Drop to add ${U.plural(items.length, 'file')}` : 'Drop to add';
  }
  function dragging(on, text) {
    Empty.dragOver(on, text);
    Queue.dropHint(on, text);
  }
  document.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); if (depth++ === 0) dragging(true, dropText(e)); });
  document.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--depth <= 0) { depth = 0; dragging(false); } });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  document.addEventListener('drop', (e) => { e.preventDefault(); depth = 0; dragging(false); });

  // ── shortcuts (none while a sheet is open; the sheet has its own) ────────
  document.addEventListener('keydown', (e) => {
    if (window.Sheets?.isOpen?.() || Menu.isOpen || Reorder.active) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key;
    if (ctrl && k.toLowerCase() === 'o') { e.preventDefault(); e.shiftKey ? addFolder() : addFiles(); return; }
    if (ctrl && k === 'Enter') { e.preventDefault(); Bar.start(); return; }
    const t = e.target;
    if (t.closest?.('input, textarea, select, [contenteditable], #panel')) return;
    if (Queue.onKey(e)) e.preventDefault();
  });

  // ── the native title bar takes the bed's color ───────────────────────────
  const darkMq = matchMedia('(prefers-color-scheme: dark)');
  function chrome() {
    const forced = document.documentElement.dataset.theme;
    const dark = forced ? forced === 'dark' : darkMq.matches;
    S.api.set_chrome?.(dark, U.hexColor('var(--bed)'), U.hexColor('var(--ink)'))?.catch?.(() => {});
  }

  async function checkUpdate() {
    try {
      S.update = await S.api.check_update();
      if (S.update) Bar.update();
    } catch { /* offline: no notice */ }
  }

  // ── boot ──────────────────────────────────────────────────────────────────
  async function boot() {
    S.api = window.pywebview.api;
    const init = await S.api.init();
    Object.assign(S, { settings: init.settings, defaults: init.defaults, qnames: init.quality_names || [], version: init.version || '', repo: init.repo || '' });
    applyTools(init);
    Queue.init();
    Panel.init();
    Bar.init();
    Empty.init();
    const [snap, plans] = await Promise.all([S.api.poll(0), S.api.preview()]);
    S.plans = plans || {};
    apply(snap);
    render({ all: true });
    chrome();
    darkMq.addEventListener('change', chrome);
    window.__ui = {
      openCompare: (id) => window.Sheets?.openCompare(id),
      openTrim: (id) => window.Sheets?.openTrim(id),
      select: (ids) => Queue.select(ids),
      setTab: (task) => Panel.setTab(task),
    };
    setTimeout(loop, 250);
    setTimeout(checkUpdate, 2500);
  }

  window.App = {
    get api() { return S.api; },
    job: (id) => S.jobs.get(id),
    onJobs(fn) { subs.add(fn); return () => subs.delete(fn); },
    settings: () => S.settings,
    toast,
    root: U.$('#app'),
    addFiles, addFolder, fetchTools, settingsChanged, pollNow,
  };

  if (window.pywebview?.api) boot();
  else window.addEventListener('pywebviewready', boot, { once: true });
})();
