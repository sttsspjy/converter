/* Sheets: one modal plate at a time that rises over the app (Compare, Trim).

   Presenting: the app recedes (scale .965, dimmed) while the sheet rises from below the window edge on the `sheet`
   spring. Both are driven by one spring (the sheet's offset in px), so every state in between is consistent and any
   motion can be interrupted: grab the grabber or the header and the sheet follows the pointer 1:1 (rubber-banding
   above its rest position); let go and it either dismisses (a fling faster than 600 px/s, or past 35 % of its
   height) or springs back carrying the release velocity. Esc and ✕ close it. Opening again mid-close retargets the
   same spring. With reduced motion the sheet and the dim cross-fade in 120 ms instead.

   While a sheet is open the rest of the page is inert, Tab cycles inside the sheet, and focus returns to where it
   was when the sheet closes. The main window checks Sheets.isOpen() before handling its own shortcuts.

     Sheets.present({ title, sub, actions: [el], body: el, size: 'full'|'auto', cls,
                      onKey(e) -> true if handled, onKeyUp(e), onClose(), onShown(), focus: el })
     Sheets.close(), Sheets.isOpen()
     Sheets.openCompare(id), Sheets.openTrim(id)          (added by compare.js and trim.js)

   Sheets.ui holds the small shared pieces both sheets are made of (keys, grooves, slabs, numerals, icons). */
'use strict';
(() => {
  const OFF = 40;                 // past the bottom edge, so the shadow is gone too
  const FLING = 600;              // px/s downwards that dismisses
  const PAST = 0.35;              // fraction of the height that dismisses

  // ── icons: 16 px grid, 1.5 px stroke, round caps (fills only for the play triangle) ─────────────
  const ICON = {
    close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
    copy: '<rect x="5.25" y="5.25" width="8.25" height="8.25" rx="1.5"/><path d="M10.75 5.25V4A1.5 1.5 0 0 0 9.25 2.5H4A1.5 1.5 0 0 0 2.5 4v5.25a1.5 1.5 0 0 0 1.5 1.5h1.25"/>',
    check: '<path d="M3.5 8.5l3 3 6-7"/>',
    reveal: '<path d="M2.5 4.25h3.6l1.4 1.5h6v6.75a.75.75 0 0 1-.75.75H3.25a.75.75 0 0 1-.75-.75z"/><path d="M6.5 10.5l3-3M7 7.5h2.5V10"/>',
    prev: '<path d="M10 4L6 8l4 4"/>',
    next: '<path d="M6 4l4 4-4 4"/>',
    wipe: '<path d="M6 5L3 8l3 3M10 5l3 3-3 3"/>',
    play: '<path d="M5 3.4v9.2a.5.5 0 0 0 .76.43l7.3-4.6a.5.5 0 0 0 0-.86l-7.3-4.6A.5.5 0 0 0 5 3.4z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M5.5 3.75v8.5M10.5 3.75v8.5" stroke-width="2.25"/>',
  };
  const icon = (n, cls = '') => `<svg class="i ${cls}" viewBox="0 0 16 16" aria-hidden="true">${ICON[n] || ''}</svg>`;
  if (window.Icons) { for (const n of ['wipe']) if (!window.Icons[n]) window.Icons[n] = icon(n); }

  // ── the app, through F1's window.App, with fallbacks so a missing piece never throws ─────────────
  const A = () => window.App || {};
  const api = () => A().api || window.pywebview?.api || {};
  const job = (id) => { try { return A().job?.(id); } catch { return undefined; } };
  const toast = (text, opts) => { try { A().toast?.(text, opts); } catch (e) { console.warn(e); } };
  const appRoot = () => A().root || document.querySelector('.app');
  /** Calls an API method if it exists; resolves to undefined instead of throwing. */
  async function call(name, ...args) {
    const f = api()[name];
    if (typeof f !== 'function') return undefined;
    try { return await f(...args); } catch (e) { console.warn(`api.${name} failed`, e); return undefined; }
  }

  // ── shared building blocks ────────────────────────────────────────────────────────────────────────
  function key(label, { ic, cls = '', title = '', attrs = '' } = {}) {
    return `<button type="button" class="sh-key ${cls}"${title ? ` title="${U.esc(title)}"` : ''} ${attrs}>${ic ? icon(ic) : ''}${label ? `<span>${U.esc(label)}</span>` : ''}</button>`;
  }
  /** A size set in Mona's width axis: loose (not pressed) or dense (pressed). */
  function num(bytes, cls = 'dense') {
    const p = U.bytesParts(bytes);
    if (!p.value) return `<span class="sh-num ${cls}">–</span>`;
    return `<span class="sh-num ${cls}">${p.value}<span class="u">${p.unit}</span></span>`;
  }
  /** Percent change as a signed string: "−92", "+5", "−0.4". */
  function pct(src, out) {
    if (!src || out == null) return null;
    const v = (out / src - 1) * 100;
    const a = Math.abs(v);
    const s = a >= 1 || a === 0 ? String(Math.round(a)) : a.toFixed(1);
    if (s === '0') return '0';
    return (v < 0 ? '−' : '+') + s;
  }

  /** The target the file was squeezed under, in MB, when there was one: compare_info's `target` (bytes, from the
      settings the job actually ran with), else the plan summary ("≤ 10 MB"), else the current settings. */
  function targetMb(j, bytes) {
    if (bytes > 0) return bytes / 1e6;
    const m = /(?:≤|under)\s*(\d+(?:\.\d+)?)\s*MB/i.exec(j?.summary || '');
    if (m) return Number(m[1]);
    let s;
    try { s = A().settings?.(); } catch { s = null; }
    if (!s || !j) return null;
    if (j.task === 'video' && s.video?.mode === 'size' && s.video.target_mb > 0) return Number(s.video.target_mb);
    if (j.task === 'gif' && s.gif?.limit_on && s.gif.limit_mb > 0) return Number(s.gif.limit_mb);
    return null;
  }

  /** The footer: the file on the scale before and after, and the verdict. */
  function weighing({ src, out, outLabel, job: j, target }) {
    const big = Math.max(src || 0, out || 0) || 1;
    const lenA = (src || 0) / big;
    const r = src ? (out || 0) / src : 1;
    const over = r > 1;
    const p = pct(src, out);
    let sub = '';
    if (src && out != null) {
      if (out < src) {
        sub = `${U.bytes(src - out)} smaller`;
        const t = targetMb(j, target);
        if (t && out <= t * 1e6) sub += `, under your ${t} MB target`;
      } else if (out > src) sub = `${U.bytes(out - src)} bigger, so keep the original`;
      else sub = 'The same size as the original';
    }
    return `<footer class="sh-foot">
      <div class="sh-weigh">
        <span class="wl">Original</span>
        <div class="sh-lane" style="--len:${lenA}"><span class="raw"></span><span class="stop"></span></div>
        <span class="wv">${num(src, 'loose')}</span>
        <span class="wl">${U.esc(outLabel)}</span>
        <div class="sh-lane${over ? ' over' : ''}" style="--len:${lenA};--r:${r}">${over ? '' : '<span class="hollow"></span>'}<span class="pressed"></span>${over ? '<span class="overrun"></span>' : ''}<span class="stop"></span></div>
        <span class="wv">${num(out, 'dense')}</span>
      </div>
      <div class="sh-verdict${over ? ' bigger' : ''}">
        ${p ? `<span class="sh-num dense">${p}<span class="u">%</span></span>` : ''}
        <span class="sub" title="${U.esc(sub)}">${U.esc(sub)}</span>
      </div>
    </footer>`;
  }

  /** A groove whose cap slides (snappy) under the pressed key. `pick(btn)` presses one; `pick(null)` lifts the cap. */
  function groove(el) {
    const cap = el.querySelector('.sh-cap');
    const x = Motion.value(0);
    const w = Motion.value(0);
    const draw = () => { cap.style.transform = `translateX(${x.x}px)`; cap.style.width = `${w.x}px`; };
    x.on(draw); w.on(draw);
    let cur = null;
    let placed = false;
    const g = {
      get current() { return cur; },
      pick(btn, animate = true) {
        cur = btn;
        for (const b of el.querySelectorAll(':scope > button')) b.setAttribute('aria-pressed', String(b === btn));
        el.classList.toggle('no-pick', !btn);
        if (!btn) return;
        const left = btn.offsetLeft;
        const width = btn.offsetWidth;
        if (!width) return;            // not laid out yet; relayout() places it later
        if (animate && placed) { x.to(left, 'snappy'); w.to(width, 'snappy'); } else { x.set(left); w.set(width); }
        placed = true;
      },
      relayout() { if (cur) { placed = false; g.pick(cur, false); } },
    };
    return g;
  }

  /** A strip of small frames across the duration, drawn into canvases as they arrive.
      Tiles come from `grab(t)` (anything drawImage takes, such as a <video> just seeked to t; one at a time) or
      `src(t)` (an image URL or data URI; `workers` at a time). With both, `src` is the fallback: it takes over the
      tiles left when `grab` throws. */
  function filmstrip(box, { count, duration, src, grab, workers = 1, aspect = 16 / 9 }) {
    box.innerHTML = '';
    const tiles = [];
    for (let i = 0; i < count; i++) { const c = document.createElement('canvas'); box.append(c); tiles.push(c); }
    const queue = tiles.map((_, i) => i);
    let stopped = false;
    let paused = null;
    let resume = null;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const at = (i) => duration * (i + 0.5) / count;
    function paint(i, pic) {
      const nw = pic.naturalWidth || pic.videoWidth || pic.width;
      const nh = pic.naturalHeight || pic.videoHeight || pic.height;
      if (!nw || !nh) return;
      const c = tiles[i];
      const h = Math.round((box.clientHeight || 40) * dpr);
      const w = Math.max(1, Math.round((box.clientWidth / count || h * aspect) * dpr));
      c.width = w; c.height = h;
      const g = c.getContext('2d');
      // cover: fill the tile, crop the rest
      const s = Math.max(w / nw, h / nh);
      g.imageSmoothingQuality = 'high';
      g.drawImage(pic, (w - nw * s) / 2, (h - nh * s) / 2, nw * s, nh * s);
      c.classList.add('in');
    }
    async function fromSrc(i) {
      const url = await src(at(i));
      if (!url || stopped) return;
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      if (!stopped) paint(i, img);
    }
    async function worker(viaGrab) {
      while (!stopped && queue.length) {
        if (paused) await paused;
        if (stopped || !queue.length) return;
        const i = queue.shift();
        if (viaGrab) {
          let pic;
          try { pic = await grab(at(i)); } catch { queue.unshift(i); return; }   // leave it to the others
          if (pic && !stopped) paint(i, pic);
        } else {
          try { await fromSrc(i); } catch { /* a missing tile just stays dark */ }
        }
      }
    }
    // the grabber is far cheaper, so it takes every tile; the server's frames only cover what it couldn't
    const fromSrcAll = () => { if (src) for (let k = 0; k < Math.max(1, workers); k++) worker(false); };
    if (grab) worker(true).then(() => { if (!stopped && queue.length) fromSrcAll(); });
    else fromSrcAll();
    return {
      stop() { stopped = true; resume?.(); },
      /** Hold back while something more important loads (the main frames). */
      hold(on) {
        if (on && !paused) paused = new Promise((r) => { resume = r; });
        else if (!on && paused) { const r = resume; paused = null; resume = null; r(); }
      },
    };
  }

  /** Frames from a hidden <video> of `url` (a string or a promise of one), seeked to each time asked: cheap filmstrip
      tiles with no server work. `grab(t)` resolves to the video showing t + offset, or throws if it can't play. */
  function videoGrabber(url, offset = 0) {
    let v = null;
    let dead = false;
    let released = false;
    const once = (evs, ms) => new Promise((res, rej) => {
      const el = v;   // release() may drop v while this waits
      const on = {};
      const done = (ok, e) => { clearTimeout(tm); for (const ev of [...evs, 'error']) el.removeEventListener(ev, on[ev]); ok ? res() : rej(e || new Error('video')); };
      for (const ev of evs) on[ev] = () => done(true);
      on.error = (e) => done(false, e);
      for (const ev of [...evs, 'error']) el.addEventListener(ev, on[ev]);
      const tm = setTimeout(() => done(false, new Error('timeout')), ms);
    });
    return {
      async grab(t) {
        if (dead || released) throw new Error('no video');
        try {
          if (!v) {
            const u = await url;
            if (!u || released) throw new Error('no url');
            v = document.createElement('video');
            v.muted = true;
            v.preload = 'auto';
            v.src = u;
          }
          if (v.readyState < 1) await once(['loadedmetadata'], 10000);
          if (released) throw new Error('released');
          v.currentTime = Math.min(t + offset, Math.max(0, (v.duration || Infinity) - 0.05));
          await once(['seeked'], 10000);
          if (released) throw new Error('released');
          if (v.readyState < 2) await once(['loadeddata', 'canplay'], 5000);
          if (released) throw new Error('released');
          return v;
        } catch (e) { dead = true; throw e; }
      },
      get used() { return !!v && !dead; },
      release() { released = true; if (v) { v.removeAttribute('src'); v.load(); v = null; } },
    };
  }

  /** Digits in fixed cells, so a moving clock keeps still without tabular figures (their zero is slashed). */
  const digits = (str) => U.esc(String(str)).replace(/\d/g, (d) => `<i class="sh-dg">${d}</i>`);

  // ── the presenter ────────────────────────────────────────────────────────────────────────────────
  let scrim = null;
  let sheet = null;
  let y = null;          // the sheet's offset from its rest position, px (one spring drives everything)
  let H = 600;           // the sheet's height
  let state = 'closed';  // 'open' | 'closing' | 'closed'
  let cur = null;        // the spec being shown
  let root = null;       // the app element that recedes
  let lastFocus = null;
  let inerted = [];
  let fade = null;       // reduced motion: the running cross-fade

  function ensure() {
    if (sheet) return;
    scrim = U.el('<div class="sh-scrim" aria-hidden="true"></div>');
    sheet = U.el('<section class="sheet" role="dialog" aria-modal="true" tabindex="-1"></section>');
    y = Motion.value(0).on(apply);
    sheet.addEventListener('pointerdown', onDown);
    scrim.addEventListener('pointerdown', (e) => { if (state === 'open' && e.button === 0) close(); });
    addEventListener('resize', () => { if (state !== 'closed') { H = sheet.offsetHeight || H; apply(y.x); cur?.onResize?.(); } });
  }

  function apply(v) {
    if (!sheet) return;
    sheet.style.transform = `translate3d(0, ${v.toFixed(2)}px, 0)`;
    const p = Math.min(1, Math.max(0, 1 - v / (H + OFF)));
    scrim.style.opacity = p.toFixed(4);
    if (root) {
      if (p > 0.0005) {
        root.style.transform = `translate3d(0, ${(6 * p).toFixed(2)}px, 0) scale(${(1 - 0.035 * p).toFixed(5)})`;
        root.style.clipPath = `inset(0 round ${(14 * p).toFixed(2)}px)`;
      } else {
        root.style.transform = '';
        root.style.clipPath = '';
      }
    }
  }

  function setInert(on) {
    if (on) {
      for (const el of document.body.children) {
        if (el === sheet || el === scrim || el.inert || el.tagName === 'SCRIPT' || el.hasAttribute('data-sheet-keep')) continue;
        el.inert = true;
        inerted.push(el);
      }
    } else {
      for (const el of inerted) el.inert = false;
      inerted = [];
    }
  }

  function header(spec) {
    const h = U.el(`<header class="sh-head">
      <div class="sh-titles"><h2 id="sh-title"></h2>${spec.sub ? '<p></p>' : ''}</div>
    </header>`);
    h.querySelector('h2').textContent = spec.title || '';
    if (spec.titleTip) h.querySelector('h2').title = spec.titleTip;
    if (spec.sub) h.querySelector('p').textContent = spec.sub;
    for (const a of spec.actions || []) h.append(a);
    const x = U.el(key('', { ic: 'close', cls: 'icon', title: 'Close (Esc)', attrs: 'aria-label="Close" data-sh-close' }));
    x.addEventListener('click', () => close());
    h.append(x);
    return h;
  }

  function present(spec) {
    ensure();
    if (state === 'open' && cur) { try { cur.onClose?.('replace'); } catch (e) { console.warn(e); } }
    if (state === 'closed') lastFocus = document.activeElement;
    fade?.forEach((a) => a.cancel());
    fade = null;
    cur = spec;
    sheet.className = `sheet${spec.size === 'auto' ? ' sh-auto' : ''}${spec.cls ? ' ' + spec.cls : ''}`;
    const body = U.el('<div class="sh-body"></div>');
    body.append(spec.body);
    sheet.replaceChildren(U.el('<div class="sh-grab" title="Drag down to close"></div>'), header(spec), body);
    sheet.setAttribute('aria-labelledby', 'sh-title');
    if (!sheet.isConnected) document.body.append(scrim, sheet);
    const r = appRoot();
    if (r !== root) { if (root) { root.classList.remove('sh-receded'); root.style.transform = ''; root.style.clipPath = ''; } root = r; }
    root?.classList.add('sh-receded');
    document.documentElement.classList.add('sh-on');
    const fresh = state === 'closed';
    state = 'open';
    setInert(true);
    addEventListener('keydown', onKey, true);
    addEventListener('keyup', onKeyUp, true);
    document.addEventListener('focusin', onFocusIn);
    H = sheet.offsetHeight || H;
    if (Motion.reduced) {
      y.set(0);
      if (fresh) fade = [sheet, scrim].map((el) => el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: 'linear' }));
    } else {
      if (fresh) y.set(H + OFF);
      y.to(0, 'sheet');
    }
    (spec.focus || sheet).focus({ preventScroll: true });
    y.done().then(() => { if (state === 'open' && cur === spec) spec.onShown?.(); });
  }

  function close({ v = 0 } = {}) {
    if (state !== 'open') return;
    state = 'closing';
    const spec = cur;
    try { spec?.onClose?.('close'); } catch (e) { console.warn(e); }
    removeEventListener('keydown', onKey, true);
    removeEventListener('keyup', onKeyUp, true);
    document.removeEventListener('focusin', onFocusIn);
    setInert(false);
    sheet.classList.add('sh-closing');
    const back = lastFocus;
    lastFocus = null;
    if (back && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
    else document.activeElement?.blur?.();
    if (Motion.reduced) {
      fade = [sheet, scrim].map((el) => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'linear', fill: 'forwards' }));
      fade[0].finished.then(() => { if (state === 'closing' && cur === spec) finish(); }, () => {});
      return;
    }
    y.to(H + OFF, 'sheet', { v });
    y.done().then(() => { if (state === 'closing' && cur === spec) finish(); });
  }

  function finish() {
    state = 'closed';
    cur = null;
    fade?.forEach((a) => a.cancel());
    fade = null;
    sheet.remove();
    scrim.remove();
    sheet.replaceChildren();
    if (root) { root.classList.remove('sh-receded'); root.style.transform = ''; root.style.clipPath = ''; }
    document.documentElement.classList.remove('sh-on');
  }

  // ── dragging the sheet by its grabber or header ──────────────────────────────────────────────────
  let drag = null;
  const track = Motion.tracker();
  function onDown(e) {
    if (state !== 'open' || e.button !== 0) return;
    const grip = e.target.closest('.sh-grab, .sh-head');
    if (!grip || e.target.closest('button, input, a, select, [data-nodrag]')) return;
    e.preventDefault();
    drag = { id: e.pointerId, py: e.clientY, y0: y.x, el: grip };
    y.stop();
    track.reset();
    track.add(0, e.clientY);
    grip.setPointerCapture(e.pointerId);
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
    sheet.classList.add('sh-dragging');
  }
  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    track.add(0, e.clientY);
    const d = drag.y0 + e.clientY - drag.py;
    y.follow(d >= 0 ? d : Motion.rubber(d, H));
  }
  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const { el } = drag;
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    drag = null;
    sheet.classList.remove('sh-dragging');
    const v = e.type === 'pointercancel' ? 0 : track.velocity().y;
    if (state === 'open' && (v > FLING || (y.x > H * PAST && v > -FLING / 2))) close({ v: Math.max(v, 0) });
    else y.to(0, 'sheet', { v });
  }

  // ── keys and focus ───────────────────────────────────────────────────────────────────────────────
  const typing = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  /** Whether the focused element does something with Space itself (a key, a link, a choice): sheets leave it alone. */
  const ownsSpace = (el) => !!el?.closest?.('button, a[href], select, summary, input, textarea, [contenteditable], [role="button"], [role="checkbox"], [role="switch"], [role="tab"], [role="option"], [role="menuitem"]');
  function focusables() {
    return [...sheet.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"]), a[href], video[controls]')]
      .filter((el) => !el.disabled && el.offsetParent !== null && !el.closest('[hidden], [inert]'));
  }
  function onKey(e) {
    if (state !== 'open') return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      close();
      return;
    }
    let handled = false;
    try { handled = !!cur?.onKey?.(e, typing(document.activeElement)); } catch (err) { console.warn(err); }
    if (handled) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.key === 'Tab') {
      const list = focusables();
      if (!list.length) { e.preventDefault(); return; }
      const i = list.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); list[list.length - 1].focus(); }
      else if (!e.shiftKey && (i === -1 || i === list.length - 1)) { e.preventDefault(); list[0].focus(); }
    }
    // The main window's own shortcuts stay quiet while a sheet is up.
    if (!typing(document.activeElement) && (e.ctrlKey || e.metaKey) && !['c', 'a', 'v', 'x'].includes(e.key.toLowerCase())) e.stopPropagation();
  }
  function onKeyUp(e) {
    if (state !== 'open') return;
    try { if (cur?.onKeyUp?.(e, typing(document.activeElement))) { e.preventDefault(); e.stopPropagation(); } } catch (err) { console.warn(err); }
  }
  function onFocusIn(e) {
    if (state === 'open' && !sheet.contains(e.target)) sheet.focus({ preventScroll: true });
  }

  const Sheets = (window.Sheets = window.Sheets || {});
  Object.assign(Sheets, {
    present,
    close: () => close(),
    isOpen: () => state === 'open',
    ui: { digits, ownsSpace, videoGrabber, icon, key, num, pct, weighing, groove, filmstrip, api, call, job, toast, targetMb, typing },
  });
  /** The spec of the open sheet (null while closed or closing). */
  Object.defineProperty(Sheets, 'current', { get: () => (state === 'open' ? cur : null), configurable: true });
})();
