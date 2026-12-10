/* The bed with nothing on it. The empty state shows three hatched footprints (the empty press) with the headline and
   the add keys (the strip's give way to them); while files are dragged over the window the footprints fill with raw material. The first-run state
   replaces it while ffmpeg is missing: one footprint that fills as the download arrives. */
'use strict';
(() => {
  const M = Model;
  const S = M.S;
  let el = {};
  let fill = [];          // springs filling the empty footprints during a drag
  let got = null;         // the spring the download's footprint fills on

  const needsSetup = () => S.missing.includes('ffmpeg') || !!S.fetch.queue?.includes('ffmpeg');
  const SETUP_TOOLS = ['ffmpeg', 'opusenc'];

  /** Bytes done and total across every tool the setup asked for, so the slab fills once, not once per tool. */
  function combined() {
    const f = S.fetch;
    const asked = (S.fetchAsked.length ? S.fetchAsked : f.queue || []).filter((n) => SETUP_TOOLS.includes(n));
    let done = 0;
    let total = 0;
    for (const n of asked) {
      const size = S.sources[n]?.size || 0;
      if (n === f.active) { total += f.total || size; done += f.done || 0; } else {
        total += size;
        if (!f.queue?.includes(n)) done += size;     // already fetched
      }
    }
    return { done, total, asked };
  }

  function update() {
    if (!el.empty) return;
    const setup = needsSetup();
    el.setup.hidden = !setup;
    el.empty.hidden = setup || !Queue.empty;
    if (setup) updateSetup();
  }

  function updateSetup() {
    const f = S.fetch;
    const want = SETUP_TOOLS.filter((n) => S.missing.includes(n));
    const size = want.reduce((a, n) => a + (S.sources[n]?.size || 0), 0);
    const both = want.length > 1;
    const text = both
      ? `Converter uses <b>ffmpeg</b> to encode and <b>opusenc</b> for Opus audio. It can fetch both from their official builds (about ${U.bytes(size)}), check them against a fixed checksum and keep them in its own folder.`
      : `Converter uses <b>ffmpeg</b> to encode. It can fetch it from its official build (about ${U.bytes(size)}), check it against a fixed checksum and keep it in its own folder.`;
    if (el.setupText._html !== text) { el.setupText._html = text; el.setupText.innerHTML = text; }

    const fetching = !!f.active && SETUP_TOOLS.includes(f.active);
    const failed = !f.active && !!f.error && SETUP_TOOLS.includes(f.failed);
    el.go.hidden = fetching;
    el.go.textContent = failed ? 'Try again' : 'Download';
    el.cancel.hidden = !fetching;
    el.fail.hidden = !failed;
    el.fail.textContent = failed ? f.error : '';
    el.line.hidden = !fetching;

    const c = combined();
    if (fetching) {
      const rest = c.asked.filter((n) => n !== f.active && f.queue.includes(n));
      el.what.innerHTML = `<b>Downloading ${f.active}</b>${rest.length ? `, then ${rest.join(', ')}` : ''}`;
      el.what.title = c.asked.map((n) => S.sources[n]?.label || n).join('\n');
      // "38.2 of 91.6 MB", with both units only when they differ
      const a = U.bytesParts(c.done);
      const b = U.bytesParts(c.total);
      const text = a.unit === b.unit ? `${a.value} of ${b.value} ${b.unit}` : `${U.bytes(c.done)} of ${U.bytes(c.total)}`;
      if (el.count._t !== text) { el.count._t = text; el.count.innerHTML = M.digits(text); }
    }
    const p = fetching && c.total ? Math.min(1, c.done / c.total) : 0;
    if (!got) got = Motion.value(p).on((v) => el.print.style.setProperty('--got', v.toFixed(4)));
    else got.to(p, 'smooth');
  }

  /** A drag of files over the window: the empty footprints fill with raw material, staggered 40 ms. */
  function dragOver(on, text = 'Drop to add') {
    if (!el.empty) return;
    el.title.textContent = on ? text : 'Drop files to make them smaller';
    fill.forEach((s, i) => {
      clearTimeout(s._t);
      s._t = setTimeout(() => s.to(on ? 1 : 0, 'smooth'), on ? i * 40 : 0);
    });
  }

  async function download() {
    const names = SETUP_TOOLS.filter((n) => S.missing.includes(n));
    if (names.length) App.fetchTools(names);
  }

  function init() {
    const $ = (id) => document.getElementById(id);
    el = {
      empty: $('empty'), setup: $('setup'), title: $('empty-title'), setupText: $('setup-text'), fail: $('setup-fail'),
      go: $('setup-go'), cancel: $('setup-cancel'), line: $('setup-line'), what: $('setup-what'), count: $('setup-count'),
      print: $('setup-print'),
    };
    fill = U.$$('#empty .lane').map((lane) => Motion.value(0).on((v) => lane.style.setProperty('--fill', v.toFixed(4))));
    U.$$('[data-add]').forEach((b) => { b.onclick = () => (b.dataset.add === 'folder' ? App.addFolder() : App.addFiles()); });
    el.go.onclick = download;
    el.cancel.onclick = () => M.call('cancel_fetch');
    $('about-version').textContent = `Converter ${S.version}`;
    const repo = $('about-repo');
    repo.textContent = `github.com/${S.repo}`;
    repo.onclick = () => M.call('open_url', `https://github.com/${S.repo}`);
    update();
  }

  window.Empty = { init, update, dragOver, get setup() { return needsSetup(); } };
})();
