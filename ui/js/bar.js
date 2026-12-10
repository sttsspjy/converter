/* The frame around the queue: the strip on top (add keys, the count, the update notice, clear keys) and the bottom
   bar (where files go, what to do when a name is taken, the running total, Cancel all and the Convert press key). */
'use strict';
(() => {
  const M = Model;
  const S = M.S;
  const CONFLICT = [['rename', 'Add a number'], ['skip', 'Skip'], ['overwrite', 'Replace']];
  let el = {};
  let saved = null;        // the spring the "saved" total counts on
  let starting = false;    // Convert was pressed and the queue hasn't caught up yet

  const savedHTML = (b) => { const p = U.bytesParts(b); return `${M.digits(p.value)}<span class="u">${p.unit}</span><em>saved</em>`; };
  /** "Converted" from "D:\Videos\Converted"; a drive root stays "D:\". */
  const folderName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() + (/^[A-Za-z]:[\\/]?$/.test(p) ? '\\' : '');

  /** "1 converting, 2 waiting, 1:34 left". The time is given only when every active file is running and has one. */
  function activeText(t) {
    const parts = [];
    if (t.running.length) parts.push(`${t.running.length} converting`);
    if (t.queued.length) parts.push(`${t.queued.length} waiting`);
    if (!t.queued.length && t.running.length && t.running.every((j) => j.eta != null)) parts.push(U.left(Math.max(...t.running.map((j) => j.eta))));
    return parts.join(', ');
  }

  function update() {
    if (!el.start) return;
    const t = M.tally();
    const setup = S.missing.includes('ffmpeg') || S.fetch.queue?.includes('ffmpeg');

    // strip; while the list is empty its add keys give way to the empty state's
    el.addFiles.disabled = el.addFolder.disabled = setup;
    el.strip.classList.toggle('bare', !t.all.length);
    const count = t.all.length ? `${U.plural(t.all.length, 'file')}${t.bytes ? `, ${U.bytes(t.bytes)}` : ''}` : '';
    if (el.count.textContent !== count) el.count.textContent = count;
    el.clearDone.hidden = !t.done.length;
    el.clearAll.hidden = t.all.length - t.active.length - t.done.length <= 0;   // else it's Clear finished, or nothing
    if (S.update) {
      el.update.hidden = false;
      el.update.lastChild.textContent = `Version ${S.update.version} is out`;
    }

    // where files go
    const o = S.settings.output;
    Controls.syncGroove(el.mode, o.mode);
    el.folder.hidden = o.mode !== 'folder';
    el.folder.classList.toggle('unset', !o.folder);
    el.folder.lastChild.textContent = o.folder ? folderName(o.folder) : 'Choose a folder';
    el.folder.title = o.folder ? `${o.folder}\nClick to change` : 'Choose the output folder';
    el.conflict.querySelector('.v').textContent = (CONFLICT.find(([v]) => v === (o.conflict || 'rename')) || CONFLICT[0])[1];

    // totals: what's been saved (counting up as each payoff lands) and what's going on
    const landed = t.done.filter((j) => !Queue.isLanding(j.id) && j.out_size != null && M.size(j));
    const bytes = landed.reduce((a, j) => a + Math.max(0, M.size(j) - j.out_size), 0);
    const active = activeText(t);
    let sub = active;
    if (!active && landed.length) sub = bytes ? `across ${U.plural(landed.length, 'file')}` : `${U.plural(landed.length, 'file')} converted`;
    el.totals.hidden = !bytes && !sub;
    el.big.hidden = !bytes;
    if (!saved) saved = Motion.value(bytes).on((v) => { el.big.innerHTML = savedHTML(v); });
    else if (bytes < saved.target) saved.set(bytes);            // cleared: no counting down
    else if (bytes > saved.target) saved.to(bytes, 'gentle');
    if (el.sub.textContent !== sub) el.sub.textContent = sub;

    el.cancelAll.hidden = !t.active.length;
    const n = t.startable.length;
    el.start.disabled = !n || starting || setup;
    const label = n ? `Convert ${U.plural(n, 'file')}` : t.active.length ? 'Converting…' : 'Convert';
    if (el.startLabel.textContent !== label) el.startLabel.textContent = label;
  }

  /** Convert what the key counts: ready files without a plan problem (a "Too long for 25 MB" file waits for its fix).
      The key stays down until a poll shows them queued. */
  async function start() {
    if (el.start.disabled) return;
    const ids = M.tally().startable.map((j) => j.id);
    if (!ids.length) return;
    starting = true;
    update();
    try {
      const n = await M.call('start', ids);
      if (n) App.toast(`Converting ${U.plural(n, 'file')}`, { icon: 'check' });
      await App.pollNow();
    } finally {
      starting = false;
      update();
    }
  }

  async function setMode(mode) {
    if (mode === S.settings.output.mode && (mode !== 'folder' || S.settings.output.folder)) return;
    const next = mode === 'folder' && !S.settings.output.folder
      ? await M.call('choose_output_folder')
      : await M.call('save_settings', { output: { mode } });
    if (next) S.settings = next;
    update();
    Panel.sync();
  }

  async function chooseFolder() {
    const next = await M.call('choose_output_folder');
    if (next) { S.settings = next; update(); Panel.sync(); }
  }

  function conflictMenu() {
    Menu.show(el.conflict, {
      label: 'If the name is taken', value: S.settings.output.conflict || 'rename',
      items: CONFLICT.map(([value, label]) => ({ value, label })),
      onPick: async (v) => {
        S.settings.output.conflict = v;
        update();
        const next = await M.call('save_settings', { output: { conflict: v } });
        if (next) S.settings = next;
      },
    });
  }

  function init() {
    const $ = (id) => document.getElementById(id);
    el = {
      strip: $('add-files').parentElement, addFiles: $('add-files'), addFolder: $('add-folder'), count: $('count'), update: $('update'),
      clearDone: $('clear-done'), clearAll: $('clear-all'),
      mode: $('dest-mode'), folder: $('dest-folder'), conflict: $('conflict'),
      totals: $('totals'), big: $('totals').querySelector('.big'), sub: $('totals').querySelector('.sub'),
      cancelAll: $('cancel-all'), start: $('start'), startLabel: $('start').querySelector('.lbl'),
    };
    el.addFiles.onclick = () => App.addFiles();
    el.addFolder.onclick = () => App.addFolder();
    el.update.onclick = () => S.update && M.call('open_url', S.update.url);
    el.clearDone.onclick = () => M.call('clear', 'finished');
    el.clearAll.onclick = () => M.call('clear', 'all');
    el.mode.onclick = (e) => { const b = e.target.closest('button'); if (b) setMode(JSON.parse(b.dataset.v)); };
    el.mode.addEventListener('keydown', Controls.grooveKeys);
    el.folder.onclick = chooseFolder;
    el.conflict.onclick = conflictMenu;
    el.cancelAll.onclick = () => M.call('cancel', null);
    el.start.onclick = start;
    update();
    document.fonts?.ready.then(() => Controls.placeCaps(el.mode.parentElement));
    addEventListener('resize', U.debounce(() => Controls.placeCaps(el.mode.parentElement), 60));
  }

  window.Bar = { init, update, start };
})();
