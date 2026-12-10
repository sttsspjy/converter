/* The queue: the list of rows on the bed. Creates, patches, orders and removes rows from polls; draws album group
   lines; owns selection and the row keyboard; glides running rows between polls; runs the finish payoffs one at a
   time. Drag to reorder lives in reorder.js. */
'use strict';
(() => {
  const M = Model;
  const S = M.S;
  const rows = new Map();          // id → Row
  const groups = new Map();        // key → <li class="group">
  const sel = new Set();
  const regrouped = new Set();     // rows that joined or left a group line, so their folder prefix changes
  let anchor = null;               // where Shift+click ranges start
  let largest = 0;                 // bytes of the largest file, the footprint ruler
  let booted = false;
  let list, scroller;

  const fpOf = (j) => (j.status === 'unsupported' ? 0 : Row.footprint(M.size(j), largest));

  // ── visibility, for the payoff (a row off screen jumps to its end state) ──
  let seen;
  function observe(row) {
    seen ??= new IntersectionObserver((entries) => {
      for (const e of entries) { const r = rows.get(e.target.dataset.id); if (r) r.visible = e.isIntersecting; }
    }, { root: scroller });
    seen.observe(row.el);
  }

  // ── the payoff, one at a time: a second finish starts 200 ms after the first ──
  // Until its payoff runs, a finished row's saving stays out of the bar's total, so the total counts up with it.
  let nextPayoff = 0;
  const landing = new Set();
  function payoff(row) {
    const wait = Math.max(0, nextPayoff - performance.now());
    nextPayoff = performance.now() + wait + 200;
    landing.add(row.id);
    setTimeout(() => {
      landing.delete(row.id);
      if (row.el.isConnected) row.finish(Motion.reduced || !row.visible || document.hidden);
      Bar.update();
    }, wait);
  }

  // ── the glide: between 250 ms polls a running row advances at its measured rate ──
  let gliding = 0;
  function glide() {
    const now = performance.now();
    let any = false;
    for (const r of rows.values()) {
      if (!r.glide || r.job?.status !== 'running') continue;
      any = true;
      r.done.to(r.glideTarget(now), 'smooth');
    }
    gliding = any ? requestAnimationFrame(glide) : 0;
  }
  const wakeGlide = () => { if (!gliding) gliding = requestAnimationFrame(glide); };

  // ── sync: called by app.js after every poll that changed something ────────
  /** changed: ids whose job changed. all: plans, settings or tools changed, so every row re-derives its text. */
  function sync({ changed = [], all = false, orderChanged = false } = {}) {
    const first = !booted;
    booted = true;

    const before = largest;
    largest = Math.max(0, ...M.jobs().filter((j) => j.status !== 'unsupported').map((j) => M.size(j) || 0));
    const rescale = largest !== before;

    const created = [];
    for (const id of S.order) {
      if (rows.has(id)) continue;
      const r = new Row(id);
      rows.set(id, r);
      created.push(r);
      observe(r);
    }
    const gone = [...rows.values()].filter((r) => !S.jobs.has(r.id));
    const layoutChanged = orderChanged || created.length || gone.length;

    if (layoutChanged) {
      Reorder.cancel();               // the list changed under a drag: put it back first
      arrange({ created, gone, animate: !first });
    }

    const want = all || rescale ? S.order : new Set([...changed, ...created.map((r) => r.id), ...queuedIds(), ...regrouped]);
    regrouped.clear();
    for (const id of want) {
      const r = rows.get(id);
      const j = S.jobs.get(id);
      if (r && j) r.patch(j, fpOf(j), { first: first || created.includes(r), payoff });
    }
    if (!first) created.forEach((r, i) => r.extrude(Math.min(i, 8) * 30));
    patchGroups();
    // Roving tab stop: the list is one Tab stop, on the focused row or else the first.
    if (layoutChanged && !list.querySelector('.row[tabindex="0"]:not(.leaving)')) {
      const r = rows.get(S.order[0]);
      if (r) r.el.tabIndex = 0;
    }
    if ([...rows.values()].some((r) => r.glide)) wakeGlide();
  }

  // "Starts after …" depends on the jobs ahead, so queued rows re-derive their line on every sync.
  const queuedIds = () => S.order.filter((id) => S.jobs.get(id)?.status === 'queued');

  /** Put rows and album group lines in queue order. Rows that stay spring from where they were (FLIP); removed rows
      collapse in place while the others close the gap. */
  function arrange({ created = [], gone = [], animate = true } = {}) {
    const seq = sequence();
    const stay = [...list.children].filter((n) => !n.classList.contains('leaving') && !gone.some((r) => r.el === n));
    const mutate = () => {
      const tops = gone.map((r) => (r.el.isConnected ? r.el.offsetTop : 0));
      gone.forEach((r, i) => {
        rows.delete(r.id);
        sel.delete(r.id);
        seen?.unobserve(r.el);
        if (animate && r.el.isConnected && !Motion.reduced) r.leave(tops[i]);
        else r.el.remove();
      });
      seq.forEach((n) => list.appendChild(n));
      for (const [key, g] of groups) if (!seq.includes(g)) { g.remove(); groups.delete(key); }
    };
    if (animate) Motion.flip(stay, mutate, 'smooth');
    else mutate();
  }

  /** The list's nodes in order: each run of two or more consecutive rows from the same folder gets a group line. */
  function sequence() {
    const seq = [];
    const js = M.jobs();
    for (let i = 0; i < js.length;) {
      const dir = js[i].rel_dir;
      let k = i;
      if (dir) while (k + 1 < js.length && js[k + 1].rel_dir === dir) k++;
      const run = js.slice(i, k + 1);
      const grouped = !!dir && run.length > 1;
      if (grouped) seq.push(groupLine(`${dir}\n${run[0].id}`, run));
      for (const j of run) {
        const r = rows.get(j.id);
        if (!r) continue;
        if (r.inGroup !== grouped) { r.inGroup = grouped; r.cache.dir = null; regrouped.add(r.id); }
        seq.push(r.el);
      }
      i = k + 1;
    }
    return seq;
  }

  function groupLine(key, members) {
    let g = groups.get(key);
    if (!g) {
      g = U.el('<li class="group" aria-hidden="true"><span class="gname"></span><span class="gsum"></span></li>');
      groups.set(key, g);
    }
    g._members = members.map((j) => j.id);
    return g;
  }

  /** "3 tracks, 92.3 MB, about 12.7 MB as Opus" */
  function patchGroups() {
    for (const g of groups.values()) {
      const js = g._members.map((id) => S.jobs.get(id)).filter(Boolean);
      if (!js.length) continue;
      const audio = js.every((j) => j.kind === 'audio');
      const total = js.reduce((a, j) => a + (M.size(j) || 0), 0);
      let after = 0;
      let known = true;
      for (const j of js) {
        const v = j.status === 'done' && j.out_size != null ? j.out_size : M.estimate(j);
        if (v == null) known = false; else after += v;
      }
      const allDone = js.every((j) => j.status === 'done' && j.out_size != null);
      const fmt = audio && js.every((j) => j.task === 'audio') ? { opus: 'Opus', mp3: 'MP3', aac: 'AAC', flac: 'FLAC' }[S.settings.audio.format] : '';
      let sum = `${U.plural(js.length, audio ? 'track' : 'file')}, ${U.bytes(total)}`;
      if (known && after) sum += allDone ? `, now ${U.bytes(after)}` : `, about ${U.bytes(after)}${fmt ? ` as ${fmt}` : ''}`;
      const name = `${Icons[audio ? 'album' : 'folder']}<span>${U.esc(M.relDir(js[0]))}</span>`;
      if (g._name !== name) { g._name = name; g.firstChild.innerHTML = name; }
      if (g.lastChild.textContent !== sum) g.lastChild.textContent = sum;
    }
  }

  // ── selection ─────────────────────────────────────────────────────────────
  function paintSel() {
    for (const r of rows.values()) {
      const on = sel.has(r.id);
      if (r.el.classList.contains('sel') !== on) {
        r.el.classList.toggle('sel', on);
        r.el.setAttribute('aria-selected', String(on));
      }
    }
  }
  /** Select `ids`. The anchor (where Shift ranges start) moves to `to` unless keepAnchor; focus goes to `to`. */
  function select(ids, { focus = true, keepAnchor = false, to = ids[ids.length - 1] } = {}) {
    sel.clear();
    ids.forEach((id) => rows.has(id) && sel.add(id));
    if (!keepAnchor) anchor = to ?? null;
    paintSel();
    const r = rows.get(to);
    if (focus && r) focusRow(r);
  }
  function focusRow(r) {
    for (const o of rows.values()) o.el.tabIndex = -1;
    r.el.tabIndex = 0;
    r.el.focus({ preventScroll: true });
    r.el.scrollIntoView({ block: 'nearest' });
  }
  const selected = () => S.order.filter((id) => sel.has(id));
  function range(from, to) {
    const a = S.order.indexOf(from);
    const b = S.order.indexOf(to);
    if (a < 0 || b < 0) return [to];
    return S.order.slice(Math.min(a, b), Math.max(a, b) + 1);
  }

  function onClick(e) {
    if (Reorder.justDropped()) return;
    const el = e.target.closest('.row');
    if (!el) { if (!e.target.closest('.group')) select([], { focus: false }); return; }
    const id = el.dataset.id;
    const a = e.target.closest('[data-act]');
    if (a) { rowAction(a.dataset.act, id, a); return; }
    if (e.target.closest('.log-wrap')) return;
    if (e.shiftKey && anchor) select(range(anchor, id), { keepAnchor: true, to: id });
    else if (e.ctrlKey || e.metaKey) {
      sel.has(id) ? sel.delete(id) : sel.add(id);
      anchor = id;
      paintSel();
      focusRow(rows.get(id));
    } else select([id]);
  }

  function onDblClick(e) {
    const el = e.target.closest('.row');
    if (!el || e.target.closest('button, .log-wrap')) return;
    const j = S.jobs.get(el.dataset.id);
    if (j?.out) S.api.reveal(j.out);
  }

  // ── row actions ───────────────────────────────────────────────────────────
  async function rowAction(act, id, btn) {
    const api = S.api;
    const j = S.jobs.get(id);
    if (!j) return;
    switch (act) {
      case 'remove': api.remove([id]); break;
      case 'cancel': api.cancel([id]); break;
      case 'retry': api.start([id]); break;
      case 'cpu': api.start([id], { encoder: 'cpu' }); break;
      case 'trim': window.Sheets?.openTrim(id); break;
      case 'compare': window.Sheets?.openCompare(id); break;
      case 'open': api.open_path(j.out); break;
      case 'reveal': api.reveal(j.out); break;
      case 'copy': copyFile(id); break;
      case 'allow': Panel.set('video', 'target_mb', Number(btn.dataset.mb)); break;
      case 'gpu': Panel.set('video', 'encoder', 'gpu'); break;
      case 'fetch': App.fetchTools([btn.dataset.tool]); break;
      case 'task':
        Menu.show(btn, {
          label: 'What to do with this file', value: j.task,
          items: j.tasks.map((t) => ({ value: t, label: M.taskLabel(j.kind, t), icon: M.TASK_ICON[t] })),
          onPick: (t) => { if (t !== j.task) api.set_task(id, t); },
        });
        break;
      case 'log': {
        const r = rows.get(id);
        r.expanded = !r.expanded;
        r.cache.status = null;
        r.patchText(j, r.mode);
        break;
      }
      case 'copylog': copyText(j.log).then((ok) => App.toast(ok ? 'Copied the ffmpeg output.' : 'Couldn’t reach the clipboard.')); break;
    }
  }

  async function copyFile(id) {
    const ok = await S.api.copy_file(id);
    App.toast(ok ? 'Copied. Paste it into Discord or a folder.' : 'Couldn’t copy it. The file may have moved.', { icon: ok ? 'check' : 'alert' });
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
    const t = document.createElement('textarea');
    t.value = text;
    t.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    return ok;
  }

  // ── keyboard (app.js routes keys here unless a sheet, a menu or a text field has them) ──
  function onKey(e) {
    const ids = selected();
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && k.toLowerCase() === 'a') { select(S.order, { focus: false }); return true; }
    if (k === 'Escape' && ids.length) { select([], { focus: false }); return true; }
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      if (!S.order.length) return false;
      const cur = S.order.indexOf(document.activeElement?.closest?.('.row')?.dataset.id ?? ids[ids.length - 1]);
      const next = S.order[Math.max(0, Math.min(S.order.length - 1, cur < 0 ? 0 : cur + (k === 'ArrowDown' ? 1 : -1)))];
      if (e.shiftKey && anchor) select(range(anchor, next), { keepAnchor: true, to: next });
      else select([next]);
      return true;
    }
    if (!ids.length) return false;
    if (k === 'Delete') { S.api.remove(ids); return true; }
    if (k === 'Enter' && !ctrl) {
      const j = S.jobs.get(ids[ids.length - 1]);
      if (M.canCompare(j)) window.Sheets?.openCompare(j.id);
      else if (j.status === 'ready' && M.canTrim(j)) window.Sheets?.openTrim(j.id);
      else return false;
      return true;
    }
    if (ctrl && k.toLowerCase() === 'c' && !String(getSelection())) {
      const j = ids.map((id) => S.jobs.get(id)).find((x) => x && M.canCompare(x));
      if (!j) return false;
      copyFile(j.id);
      return true;
    }
    return false;
  }

  function init() {
    list = U.$('#rows');
    scroller = U.$('#queue');
    list.addEventListener('click', onClick);
    list.addEventListener('dblclick', onDblClick);
    scroller.addEventListener('click', (e) => { if (e.target === scroller) select([], { focus: false }); });
    Reorder.init({ list, scroller, rows, selected, select, arrange: () => arrange({ animate: false }) });
  }

  window.Queue = {
    init, sync, onKey, select, selected,
    row: (id) => rows.get(id),
    isLanding: (id) => landing.has(id),
    get empty() { return !S.order.length; },
  };
})();
