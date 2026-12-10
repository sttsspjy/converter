/* Compare: the before/after sheet for a finished job (the app's signature feature).

   Visual (video, GIF, image): full-resolution frames of the original and the output at the same moment, drawn in
   one box at one scale, so a 720p output next to a 1080p original shows its real softness. A wipe divider follows
   the pointer 1:1 (a click jumps it on `snappy`); holding Space blinks the other side full-frame. Zoom Fit / 1:1 /
   2× (1:1 = one image pixel per screen pixel), wheel zoom anchored at the pointer, drag to pan, double-click to
   toggle Fit and 1:1 at that point, and a navigator while zoomed. Below, a filmstrip timeline (← → by frame, Shift
   by second, Home/End). Frames load progressively: the last frame stays up until both sides of the next one have
   decoded, requests are debounced, only one pair is in flight, and the newest wanted moment always wins.

   Audio: two <audio> elements kept in lockstep, the inactive one silent; A/B (or Tab) switches at the same position
   with a 30 ms equal-power cross-fade through WebAudio, Space plays and pauses, and the waveform (decoded cheaply at
   8 kHz with decodeAudioData) is the seek bar. A side that can't be played is shown and skipped.

   The footer is the queue's vocabulary: the file on the scale before and after, and the verdict. */
'use strict';
(() => {
  const ui = () => window.Sheets.ui;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const furl = (base, t, extra = '') => `${base}${base.includes('?') ? '&' : '?'}t=${(+t).toFixed(4)}${extra}`;
  const RES = [360, 480, 540, 576, 720, 1080, 1440, 2160, 4320];
  const res = (w, h) => (w >= h && RES.includes(h) ? `${h}p` : h > w && RES.includes(w) ? `${w}p` : `${w}×${h}`);
  // A listening clock in whole seconds ("1:07"); tenths only for clips under 10 s, where they matter.
  const pad2 = (n) => String(n).padStart(2, '0');
  const mss = (s) => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`; };
  const listenClock = (d) => (d >= 10 ? mss : U.clock);

  async function openCompare(id) {
    const S = ui();
    const j = S.job(id);
    const info = await S.call('compare_info', id);
    if (!info || !info.src || !info.out) {
      S.toast(j && j.status !== 'done' ? 'Compare opens once the file has finished.' : "Can't compare this file. Its converted copy is missing.");
      return;
    }
    const ctl = info.mode === 'audio' ? audioSheet(id, j, info) : visualSheet(id, j, info);
    window.Sheets.present(ctl);
  }

  // ── shared: header keys, job watching ─────────────────────────────────────────────────────────────
  function headerKeys(id, j) {
    const S = ui();
    const copy = U.el(S.key('Copy file', { ic: 'copy', title: 'Copy the file, then paste it into Discord or a folder (Ctrl+C)' }));
    const reveal = U.el(S.key('Show in folder', { ic: 'reveal', title: 'Show the converted file in Explorer' }));
    let flashT = 0;
    const doCopy = async () => {
      const ok = await S.call('copy_file', id);
      if (ok) {
        S.toast('Copied. Paste it into Discord or a folder.');
        copy.querySelector('svg').outerHTML = S.icon('check');
        copy.classList.add('done');
        clearTimeout(flashT);
        flashT = setTimeout(() => { copy.querySelector('svg').outerHTML = S.icon('copy'); copy.classList.remove('done'); }, 1600);
      } else {
        S.toast("Couldn't copy the file. It may have moved, or another app is holding the clipboard.");
      }
    };
    copy.addEventListener('click', doCopy);
    reveal.addEventListener('click', () => { const o = (S.job(id) || j)?.out; if (o) S.call('reveal', o); });
    if (!(S.job(id) || j)?.out) reveal.hidden = true;
    return { keys: [copy, reveal], copy: doCopy, stop: () => clearTimeout(flashT) };
  }
  /** Closes the sheet when its job goes away or stops being a finished job. */
  function watchJob(id) {
    const onJobs = window.App?.onJobs;
    if (typeof onJobs !== 'function') return () => {};
    let off = null;
    try {
      off = onJobs(() => {
        const j = ui().job(id);
        if (!j || j.status !== 'done') window.Sheets.close();
      });
    } catch { /* no subscription, no harm */ }
    return () => { try { off?.(); } catch { /* ignore */ } };
  }
  const titleTip = (j) => (j?.path ? j.path : j?.name || '');

  // ══ visual ═══════════════════════════════════════════════════════════════════════════════════════
  function visualSheet(id, j, info) {
    const S = ui();
    const src = info.src;
    const out = info.out;
    const still = !!info.still || !(info.duration > 0);
    const dur = still ? 0 : +info.duration;
    const fps = info.fps > 0 ? +info.fps : info.frames > 0 && dur ? info.frames / dur : 30;
    const nFrames = still ? 1 : Math.max(1, info.frames > 0 ? +info.frames : Math.round(dur * fps));
    const dpr = () => window.devicePixelRatio || 1;

    const dims = (s) => (s.width && s.height ? `${s.width}×${s.height}` : '');
    const scaled = src.width && src.height && out.width && out.height && (src.width !== out.width || src.height !== out.height);
    const whatA = [src.label, dims(src)].filter(Boolean).join(' ');
    const whatB = [out.label, dims(out)].filter(Boolean).join(' ') + (scaled ? `, shown at ${res(src.width, src.height)}` : '');

    const head = headerKeys(id, j);
    const body = U.el(`<div class="cmp">
      <div class="cmp-stage cold" tabindex="0" aria-label="Original and compressed, same moment. Arrow keys step, Space flips sides, 0 1 2 zoom.">
        <div class="cmp-ph"><img alt=""></div>
        <div class="cmp-view cmp-a"><div class="cmp-in"></div></div>
        <div class="cmp-view cmp-b"><div class="cmp-in"></div></div>
        <div class="cmp-wipe"><span class="cmp-puck" title="Drag to compare">${S.icon('wipe')}</span></div>
        <div class="cmp-tag a"><span>Original</span>${S.num(src.size, 'loose')}<span class="what"></span></div>
        <div class="cmp-tag b"><span>Compressed</span>${S.num(out.size, 'dense')}<span class="what"></span></div>
        <div class="cmp-nav" title="Drag to look around"><img alt=""><i></i></div>
        <div class="cmp-zoom">
          <span class="pct" hidden></span>
          <div class="sh-groove" role="group" aria-label="Zoom"><span class="sh-cap"></span>
            <button type="button" data-z="fit" title="Fit (0)">Fit</button><button type="button" data-z="1" title="Actual pixels (1)">1:1</button><button type="button" data-z="2" title="Twice actual pixels (2)">2×</button>
          </div>
        </div>
        <div class="cmp-tag wait" role="status">${still ? 'Loading both pictures…' : 'Loading both frames…'}</div>
        <div class="cmp-err"></div>
      </div>
      ${still ? '' : `<div class="cmp-time">
        <div class="cmp-steps">${S.key('', { ic: 'prev', title: 'Previous frame (Left arrow, Shift for a second)', attrs: 'aria-label="Previous frame" data-step="-1"' })}${S.key('', { ic: 'next', title: 'Next frame (Right arrow, Shift for a second)', attrs: 'aria-label="Next frame" data-step="1"' })}</div>
        <div class="cmp-film" tabindex="0" role="slider" aria-label="Moment" aria-valuemin="0" aria-valuemax="${dur}"><div class="sh-tiles"></div><span class="sh-head-mark"></span></div>
        <div class="cmp-clock"><b>${S.digits('0:00.0')}</b> of ${U.clock(dur)}</div>
      </div>`}
      ${S.weighing({ src: src.size, out: out.size, outLabel: 'Compressed', job: j, target: info.target })}
    </div>`);
    body.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0';
    const $ = (s) => body.querySelector(s);
    $('.cmp-tag.a .what').textContent = whatA;
    $('.cmp-tag.b .what').textContent = whatB;
    $('.cmp-tag.b .what').title = whatB;
    const stage = $('.cmp-stage');
    const inA = $('.cmp-a .cmp-in');
    const viewB = $('.cmp-b');
    const inB = $('.cmp-b .cmp-in');
    const wipeEl = $('.cmp-wipe');
    const nav = $('.cmp-nav');
    const navImg = $('.cmp-nav img');
    const navRect = $('.cmp-nav i');
    const pctEl = $('.cmp-zoom .pct');
    const ph = $('.cmp-ph');
    const waitTag = $('.cmp-tag.wait');
    const errEl = $('.cmp-err');
    const film = $('.cmp-film');
    const tiles = $('.sh-tiles');
    const headMark = $('.cmp-film .sh-head-mark');
    const clockEl = $('.cmp-clock');
    const zoomG = S.groove($('.cmp-zoom .sh-groove'));
    const zbtn = (z) => $(`.cmp-zoom button[data-z="${z}"]`);
    // until the frames arrive: the job's own thumbnail (a frame from 20 % in), softened, in the frame box
    const thumb = j?.thumb || S.job(id)?.thumb;
    if (thumb) ph.firstElementChild.src = thumb;
    else ph.hidden = true;

    // ── geometry ──
    let W = 0;
    let Hs = 0;
    let iw = src.width || out.width || 1920;   // the reference box: the original frame's pixels
    let ih = src.height || out.height || 1080;
    let imgA = null;
    let imgB = null;
    let fitted = false;
    const vs = Motion.value(1);
    const vx = Motion.value(0);
    const vy = Motion.value(0);
    const wipe = Motion.value(0.5);
    let blinkSide = null;

    const sFit = () => (W && Hs ? Math.min(W / iw, Hs / ih) : 1);
    const s1 = () => 1 / dpr();
    const sMin = () => Math.min(sFit(), s1());
    const sMax = () => Math.max(s1() * 8, sFit() * 2);
    function bounds(s, x, y) {
      const w = iw * s;
      const h = ih * s;
      return [w <= W ? (W - w) / 2 : clamp(x, W - w, 0), h <= Hs ? (Hs - h) / 2 : clamp(y, Hs - h, 0)];
    }
    const near = (a, b) => Math.abs(a / b - 1) < 0.01;
    const zoomName = (s) => (near(s, sFit()) ? 'fit' : near(s, s1()) ? '1' : near(s, 2 * s1()) ? '2' : null);

    function render() {
      const s = vs.x;
      const t = `translate3d(${vx.x}px, ${vy.x}px, 0) scale(${s})`;
      for (const img of [imgA, imgB]) {
        if (!img) continue;
        img.style.transform = t;
        // at 2+ screen pixels per image pixel, show the pixels themselves, not a blur of them
        const px = s * dpr() * (iw / (img.naturalWidth || iw)) >= 1.999;
        if (img.classList.contains('px') !== px) img.classList.toggle('px', px);
      }
      // navigator: the visible part of the frame
      if (W && navW) {
        const k = navW / iw;
        const x0 = clamp(-vx.x / s, 0, iw);
        const y0 = clamp(-vy.x / s, 0, ih);
        const x1 = clamp((W - vx.x) / s, 0, iw);
        const y1 = clamp((Hs - vy.x) / s, 0, ih);
        navRect.style.transform = `translate(${(x0 * k).toFixed(1)}px, ${(y0 * k).toFixed(1)}px)`;
        navRect.style.width = `${((x1 - x0) * k).toFixed(1)}px`;
        navRect.style.height = `${((y1 - y0) * k).toFixed(1)}px`;
      }
    }
    vs.on(render); vx.on(render); vy.on(render);

    function renderWipe() {
      const wx = blinkSide === 'b' ? 0 : blinkSide === 'a' ? W : clamp(wipe.x, 0, 1) * W;
      viewB.style.transform = `translate3d(${wx}px, 0, 0)`;
      inB.style.transform = `translate3d(${-wx}px, 0, 0)`;
      wipeEl.style.transform = `translate3d(${wx}px, 0, 0)`;
    }
    wipe.on(renderWipe);

    function zoomState() {
      const s = vs.target;
      const z = zoomName(s);
      zoomG.pick(z ? zbtn(z) : null);
      pctEl.hidden = !!z;
      if (!z) pctEl.innerHTML = `${S.digits(Math.round((s / s1()) * 100))} %`;
      stage.classList.toggle('zoomed', s > sFit() * 1.01);
    }
    function animateTo(s, x, y, preset = 'smooth') {
      [x, y] = bounds(s, x, y);
      vs.to(s, preset); vx.to(x, preset); vy.to(y, preset);
      zoomState();
    }
    function setView(s, x, y) {
      [x, y] = bounds(s, x, y);
      vs.set(s); vx.set(x); vy.set(y);
      zoomState();
    }
    /** Zoom to scale s keeping the image point under (px, py) where it is. */
    function zoomAt(px, py, s, preset) {
      s = clamp(s, sMin(), sMax());
      const ix = (px - vx.x) / vs.x;
      const iy = (py - vy.x) / vs.x;
      animateTo(s, px - ix * s, py - iy * s, preset);
    }
    function zoomTo(z) {
      if (z === 'fit') { const s = sFit(); animateTo(s, (W - iw * s) / 2, (Hs - ih * s) / 2); }
      else zoomAt(W / 2, Hs / 2, z === '2' ? 2 * s1() : s1());
    }

    function layoutPh() {
      if (!W || ph.hidden || !stage.classList.contains('cold')) return;
      const s = sFit();
      Object.assign(ph.style, { left: `${(W - iw * s) / 2}px`, top: `${(Hs - ih * s) / 2}px`, width: `${iw * s}px`, height: `${ih * s}px` });
    }
    /** The first pair of frames is in: they cross-fade in over the placeholder, then the divider appears. */
    function reveal() {
      if (!stage.classList.contains('cold')) return;
      stage.classList.add('revealing');
      stage.classList.remove('cold');
      setTimeout(() => { stage.classList.remove('revealing'); ph.remove(); }, 420);
    }

    let navW = 0;
    function layoutNav() {
      const k = 112 / Math.max(iw, ih * 1.6);
      navW = Math.round(iw * k);
      nav.style.width = `${navW}px`;
      nav.style.height = `${Math.round(ih * k)}px`;
    }
    layoutNav();

    const ro = new ResizeObserver(() => {
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      if (!w || !h || (w === W && h === Hs)) return;
      const wasFit = !fitted || zoomName(vs.target) === 'fit';
      W = w; Hs = h;
      if (wasFit) { const s = sFit(); setView(s, (W - iw * s) / 2, (Hs - ih * s) / 2); fitted = true; }
      else setView(vs.target, vx.target, vy.target);
      renderWipe();
      layoutPh();
      zoomG.relayout();
    });
    ro.observe(stage);
    // the timeline measures itself: its width also moves with the clock beside it
    const filmRo = film && new ResizeObserver(() => { if (film.clientWidth !== filmW) layoutFilm(); });
    filmRo?.observe(film);
    if (film) ro.observe(film);

    // ── frames: progressive, cached, newest wins ──
    const cache = new Map();          // `${side}|${k}` → { url, time, cost }, least recently used first
    const CACHE_N = 24;
    const CACHE_BYTES = 200e6;
    let cacheBytes = 0;
    const shownUrls = new Set();
    const ac = new AbortController();
    let closed = false;
    async function fetchFrame(side, k) {
      const key = `${side}|${k}`;
      const hit = cache.get(key);
      if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
      const base = info[side].frame;
      if (!base) throw new Error('no frame url');
      const t = still ? 0 : Math.min((k + 0.5) / fps, Math.max(0, dur - 1e-3));
      const r = await fetch(furl(base, t), { signal: ac.signal });
      if (!r.ok) throw new Error(`frame ${r.status}`);
      const ft = parseFloat(r.headers.get('X-Frame-Time'));
      const blob = await r.blob();
      // what it costs to keep: the file itself plus the picture once decoded (w × h × 4); 4K frames add up fast
      const dims = info[side];
      const cost = blob.size + (dims.width || iw) * (dims.height || ih) * 4;
      const entry = { url: URL.createObjectURL(blob), time: Number.isFinite(ft) ? ft : k / fps, cost };
      cache.set(key, entry);
      cacheBytes += cost;
      // least recently used first, until both caps hold; never the pictures on screen
      for (const [old, e] of cache) {
        if (cache.size <= CACHE_N && cacheBytes <= CACHE_BYTES) break;
        if (shownUrls.has(e.url) || e === entry) continue;
        cache.delete(old);
        cacheBytes -= e.cost;
        URL.revokeObjectURL(e.url);
      }
      return entry;
    }
    async function decoded(url) {
      const img = new Image();
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      return img;
    }

    // The server suggests an output keyframe near 40 % in (it decodes at once); else 40 % in.
    let want = still ? 0 : clamp(Math.round(info.start != null ? info.start * fps : nFrames * 0.4), 0, nFrames - 1);
    let showing = -1;
    let busy = false;
    let loadT = 0;
    let strip = null;
    let firstDone = null;
    const firstShown = new Promise((r) => { firstDone = r; });

    async function load() {
      if (busy || closed) return;
      busy = true;
      strip?.hold(true);
      while (!closed && showing !== want) {
        const k = want;
        clockEl?.classList.add('pending');
        try {
          const [a, b] = await Promise.all([fetchFrame('src', k), fetchFrame('out', k)]);
          const [ia, ib] = await Promise.all([decoded(a.url), decoded(b.url)]);
          if (closed) break;
          if (showing === -1 && ia.naturalWidth) {
            // the reference box is the original frame as served (it may be capped below the file's own size)
            iw = ia.naturalWidth; ih = ia.naturalHeight;
            layoutNav();
            fitted = false;
            if (W) { const s = sFit(); setView(s, (W - iw * s) / 2, (Hs - ih * s) / 2); fitted = true; }
            layoutPh();
          }
          for (const [img, box] of [[ia, inA], [ib, inB]]) {
            img.style.width = `${iw}px`;
            img.style.height = `${ih}px`;
            box.replaceChildren(img);
          }
          shownUrls.clear(); shownUrls.add(a.url); shownUrls.add(b.url);
          imgA = ia; imgB = ib;
          navImg.src = a.url;
          render();
          showing = k;
          if (!still && k === want) setClock(b.time);
          errEl.classList.remove('show');
          reveal();
          firstDone();
        } catch (e) {
          if (closed || e.name === 'AbortError') break;
          errEl.textContent = still ? "Couldn't read one of the pictures." : `Couldn't read the frame at ${U.clock(k / fps)}. Try another moment.`;
          errEl.classList.add('show');
          if (showing === -1) waitTag.hidden = true;
          showing = k;
          firstDone();
        }
      }
      clockEl?.classList.remove('pending');
      busy = false;
      strip?.hold(false);
    }
    function seek(k, delay = 60) {
      if (still) return;
      want = clamp(Math.round(k), 0, nFrames - 1);
      setClock(want / fps);
      clearTimeout(loadT);
      loadT = setTimeout(load, delay);
    }

    // ── timeline ──
    let filmW = 0;
    function setClock(t) {
      if (!clockEl) return;
      const f = dur ? clamp(t / dur, 0, 1) : 0;
      headMark.style.transform = `translate3d(${(f * filmW).toFixed(1)}px, 0, 0)`;
      clockEl.firstElementChild.innerHTML = S.digits(U.clock(t));
      film.setAttribute('aria-valuenow', t.toFixed(2));
      film.setAttribute('aria-valuetext', U.clock(t));
    }
    function layoutFilm() {
      filmW = film.clientWidth;
      setClock(want / fps);
    }
    let grabber = null;
    function startStrip() {
      if (!film || strip || closed) return;
      const count = clamp(Math.round(film.clientWidth / (40 * (iw / ih))), 4, 16);
      // Small frames from a hidden copy of a side this webview can play, seeked tile by tile (no server work); the
      // server's small frames (h=80) when neither plays, one at a time so a render slot stays free for the main
      // frames when you move.
      const side = src.playable && src.url ? 'src' : out.playable && out.url ? 'out' : null;
      grabber = side && S.videoGrabber(info[side].url, side === 'src' ? +info.offset || 0 : 0);
      strip = S.filmstrip(tiles, { count, duration: dur, aspect: iw / ih, grab: grabber?.grab, workers: 1,
        src: (t) => furl(out.frame, Math.min(t, dur - 1e-3), '&h=80') });
    }
    if (film) {
      const kAt = (e) => { const r = film.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * (nFrames - 1); };
      let scrub = null;
      film.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        scrub = e.pointerId;
        film.setPointerCapture(e.pointerId);
        seek(kAt(e), 30);
      });
      film.addEventListener('pointermove', (e) => { if (scrub === e.pointerId) seek(kAt(e)); });
      const end = (e) => { if (scrub === e.pointerId) { scrub = null; seek(kAt(e), 0); } };
      film.addEventListener('pointerup', end);
      film.addEventListener('pointercancel', () => { scrub = null; });
      body.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => seek(want + Number(b.dataset.step), 30)));
    }

    // ── stage pointer: wipe, pan, click-to-jump, double-click zoom, wheel zoom ──
    const track = Motion.tracker();
    let g = null;
    let hover = null;
    const local = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const cold = () => stage.classList.contains('cold');
    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || cold() || e.target.closest('.cmp-zoom, .cmp-nav')) return;
      const [px, py] = local(e);
      const onLine = !!e.target.closest('.cmp-puck') || Math.abs(px - wipe.x * W) <= 12;
      const zoomed = vs.target > sFit() * 1.01;
      g = { id: e.pointerId, sx: e.clientX, sy: e.clientY, px, py, moved: false, mode: onLine ? 'wipe' : zoomed ? 'pan' : 'chase', x0: vx.x, y0: vy.x };
      stage.setPointerCapture(e.pointerId);
      if (g.mode === 'wipe') { wipe.stop(); stage.classList.add('wiping'); }
      else if (g.mode === 'chase') wipe.to(clamp(px / W, 0, 1), 'snappy');
      else { vs.stop(); vx.stop(); vy.stop(); track.reset(); track.add(e.clientX, e.clientY); }
    });
    stage.addEventListener('pointermove', (e) => {
      const [px, py] = local(e);
      hover = [px, py];
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.sx;
      const dy = e.clientY - g.sy;
      if (!g.moved && Math.hypot(dx, dy) < 3) return;
      g.moved = true;
      if (g.mode === 'wipe') wipe.follow(clamp(px / W, 0, 1));
      else if (g.mode === 'chase') {
        const f = clamp(px / W, 0, 1);
        if (Math.abs(wipe.x - f) * W < 1.5) { g.mode = 'wipe'; wipe.follow(f); } else wipe.to(f);
      } else {
        stage.classList.add('panning');
        track.add(e.clientX, e.clientY);
        const s = vs.x;
        const [bx, by] = bounds(s, g.x0 + dx, g.y0 + dy);
        // past an edge the picture rubber-bands
        const rx = g.x0 + dx - bx;
        const ry = g.y0 + dy - by;
        vx.follow(bx + (rx ? Motion.rubber(rx, W) : 0));
        vy.follow(by + (ry ? Motion.rubber(ry, Hs) : 0));
      }
    });
    const up = (e) => {
      if (!g || e.pointerId !== g.id) return;
      const was = g;
      g = null;
      stage.classList.remove('wiping', 'panning');
      if (was.mode === 'pan') {
        if (!was.moved) { wipe.to(clamp(was.px / W, 0, 1), 'snappy'); return; }
        const v = track.velocity();
        const [tx, ty] = bounds(vs.x, vx.x + v.x * 0.22, vy.x + v.y * 0.22);
        vx.to(tx, 'smooth', { v: v.x });
        vy.to(ty, 'smooth', { v: v.y });
      }
    };
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', up);
    stage.addEventListener('pointerleave', () => { hover = null; });
    stage.addEventListener('dblclick', (e) => {
      if (cold() || e.target.closest('.cmp-zoom, .cmp-nav, .cmp-puck')) return;
      const [px, py] = local(e);
      if (zoomName(vs.target) !== 'fit') zoomTo('fit');
      else zoomAt(px, py, s1());
    });
    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (cold()) return;
      const [px, py] = local(e);
      const d = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
      zoomAt(px, py, vs.target * Math.exp(-d * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { passive: false });
    $('.cmp-zoom .sh-groove').addEventListener('click', (e) => { const b = e.target.closest('button[data-z]'); if (b) zoomTo(b.dataset.z); });

    // the navigator: click or drag to look somewhere else
    let navDrag = null;
    const navTo = (e, follow) => {
      const r = nav.getBoundingClientRect();
      const ix = ((e.clientX - r.left) / r.width) * iw;
      const iy = ((e.clientY - r.top) / r.height) * ih;
      const s = vs.target;
      const [x, y] = bounds(s, W / 2 - ix * s, Hs / 2 - iy * s);
      if (follow) { vx.follow(x); vy.follow(y); } else { vx.to(x, 'smooth'); vy.to(y, 'smooth'); }
    };
    nav.addEventListener('pointerdown', (e) => { if (e.button) return; e.stopPropagation(); navDrag = e.pointerId; nav.setPointerCapture(e.pointerId); navTo(e, false); });
    nav.addEventListener('pointermove', (e) => { if (navDrag === e.pointerId) navTo(e, true); });
    nav.addEventListener('pointerup', () => { navDrag = null; });

    // ── Space: blink the other side full-frame ──
    function blink(on) {
      if (on) {
        blinkSide = hover ? (hover[0] < wipe.x * W ? 'b' : 'a') : wipe.x >= 0.5 ? 'b' : 'a';
        stage.classList.add('blink', `blink-${blinkSide}`);
      } else {
        blinkSide = null;
        stage.classList.remove('blink', 'blink-a', 'blink-b');
      }
      renderWipe();
    }
    const onBlur = () => blinkSide && blink(false);
    addEventListener('blur', onBlur);

    const unwatch = watchJob(id);
    load();
    firstShown.then(() => setTimeout(startStrip, 120));

    return {
      title: j?.name || 'Compare',
      titleTip: titleTip(j),
      sub: still
        ? 'Both pictures at one scale. Drag the line to compare, scroll to zoom, hold Space to flip sides.'
        : 'The same frame from both files. Drag the line to compare, scroll to zoom, hold Space to flip sides.',
      actions: head.keys,
      body,
      size: 'full',
      cls: 'sh-compare',
      onShown() { zoomG.relayout(); },
      onResize() { zoomG.relayout(); },
      onKey(e, typing) {
        if (typing) return false;
        const k = e.key;
        // hold Space to flip sides: from the stage or the sheet itself, not from a focused key (Space presses it)
        if (e.code === 'Space') {
          if (S.ownsSpace(document.activeElement)) return false;
          if (!e.repeat && !blinkSide && !cold()) blink(true);
          return true;
        }
        if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'c' && !String(getSelection())) { head.copy(); return true; }
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        if (k === '0') { zoomTo('fit'); return true; }
        if (k === '1') { zoomTo('1'); return true; }
        if (k === '2') { zoomTo('2'); return true; }
        if (still) return false;
        const step = e.shiftKey ? Math.max(1, Math.round(fps)) : 1;
        if (k === 'ArrowLeft') { seek(want - step); return true; }
        if (k === 'ArrowRight') { seek(want + step); return true; }
        if (k === 'Home') { seek(0); return true; }
        if (k === 'End') { seek(nFrames - 1); return true; }
        return false;
      },
      onKeyUp(e) {
        if (e.code === 'Space' && blinkSide) { blink(false); return true; }
        return false;
      },
      onClose() {
        closed = true;
        ac.abort();
        clearTimeout(loadT);
        strip?.stop();
        grabber?.release();
        ro.disconnect();
        filmRo?.disconnect();
        unwatch();
        head.stop();
        removeEventListener('blur', onBlur);
        vs.stop(); vx.stop(); vy.stop(); wipe.stop();
        // the pictures stay up while the sheet falls; free them after
        setTimeout(() => { for (const e of cache.values()) URL.revokeObjectURL(e.url); cache.clear(); }, 1500);
      },
      _test: { get state() { return { W, Hs, iw, ih, s: vs.x, x: vx.x, y: vy.x, wipe: wipe.x, want, showing, blinkSide, zoom: zoomName(vs.target), sFit: sFit(), s1: s1() }; }, get cache() { return { n: cache.size, bytes: cacheBytes }; } },
    };
  }

  // ══ audio A/B ════════════════════════════════════════════════════════════════════════════════════
  function audioSheet(id, j, info) {
    const S = ui();
    const side = { a: info.src, b: info.out };
    const head = headerKeys(id, j);
    const kbps = /(\d+)\s*kbps/.exec(j?.summary || '');
    const titleB = `${side.b.label || 'Converted'}${kbps ? ` ${kbps[1]} kbps` : ''}`;
    const cover = side.a.frame || side.b.frame || null;   // the embedded cover art, when the file has one
    const body = U.el(`<div class="cmp cmp-audio">
      <div class="ab-stage" tabindex="0" role="slider" aria-label="Position" aria-valuemin="0">
        ${cover ? '<img class="ab-cover" alt="" draggable="false">' : ''}
        <div class="ab-wave flat"><i class="rest"></i><i class="done"></i></div>
        <div class="ab-track"></div>
        <span class="ab-ghost"></span>
        <span class="ab-head"></span>
        <div class="cmp-note"></div>
      </div>
      <div class="ab-ctl">
        <button type="button" class="ab-play" aria-label="Play (Space)" title="Play (Space)">${S.icon('play', 'play')}</button>
        <span class="ab-clock"><b>${S.digits('0:00')}</b> of ${listenClock(+info.duration || 0)(+info.duration || 0)}</span>
        <div class="sh-groove ab-groove" role="group" aria-label="Listen to"><span class="sh-cap"></span>
          <button type="button" class="a" data-k="a" title="Original (A)"><span class="letter">A</span><span class="t">Original</span><small></small></button>
          <button type="button" class="b" data-k="b" title="${U.esc(titleB)} (B)"><span class="letter">B</span><span class="t"></span><small></small></button>
        </div>
      </div>
      ${S.weighing({ src: side.a.size, out: side.b.size, outLabel: side.b.label || 'Converted', job: j, target: info.target })}
    </div>`);
    const $ = (s) => body.querySelector(s);
    const stage = $('.ab-stage');
    const wave = $('.ab-wave');
    const headEl = $('.ab-head');
    const ghost = $('.ab-ghost');
    const note = $('.cmp-note');
    const playBtn = $('.ab-play');
    const clockEl = $('.ab-clock');
    const btn = { a: $('.ab-groove .a'), b: $('.ab-groove .b') };
    btn.b.querySelector('.t').textContent = titleB;
    if (cover) {
      const im = $('.ab-cover');
      im.addEventListener('load', () => { stage.classList.add('has-cover'); drawWave(); paint(); }, { once: true });
      im.addEventListener('error', () => im.remove(), { once: true });
      im.src = cover;
    }
    const groove = S.groove($('.ab-groove'));

    const els = { a: new Audio(), b: new Audio() };
    const ok = { a: false, b: false };      // can be played (loaded far enough)
    const dead = { a: false, b: false };    // can't be played at all
    let cur = 'b';
    let picked = false;    // the listener chose a side themselves
    let playing = false;
    let ctx = null;
    let noGraph = false;
    const gains = {};
    let closed = false;
    let dur = +info.duration || 0;
    let pos = 0;           // position while paused
    let raf = 0;
    let lastSync = 0;

    function sub(k) {
      const s = side[k];
      const small = btn[k].querySelector('small');
      if (dead[k]) small.textContent = "Can't be played here";
      else if (!ok[k] && s.transcoded) small.textContent = 'Preparing…';
      else small.textContent = k === 'a' ? `${s.label ? s.label + ' ' : ''}${U.bytes(s.size)}` : U.bytes(s.size);
      // a decode still being prepared can't be switched to yet
      btn[k].disabled = dead[k] || (!ok[k] && !!s.transcoded);
    }
    function refresh() {
      sub('a'); sub('b');
      const any = (ok.a || ok.b) && !(dead.a && dead.b);
      playBtn.disabled = !any;
      // The play key stays disabled and the A/B keys say "Preparing…" while files load; the stage only speaks up
      // when there's nothing else to show.
      if (dead.a && dead.b) { note.textContent = 'Neither file can be played here.'; note.classList.add('show'); }
      else if (!ok.a && !ok.b && wave.classList.contains('flat')) { note.textContent = 'Getting both files ready…'; note.classList.add('show'); }
      else note.classList.remove('show');
      if (dead[cur] && !dead[other(cur)]) choose(other(cur), true);
      // while one side's decode is still being prepared, listen to the other one rather than to silence
      else if (!picked && !ok[cur] && side[cur].transcoded && ok[other(cur)]) choose(other(cur), true);
    }
    const other = (k) => (k === 'a' ? 'b' : 'a');
    const master = () => (ok[cur] ? els[cur] : ok[other(cur)] ? els[other(cur)] : null);

    for (const k of ['a', 'b']) {
      const el = els[k];
      const s = side[k];
      if (!s.url || s.playable === false) { dead[k] = true; continue; }
      el.preload = 'auto';
      el.crossOrigin = 'anonymous';
      let retried = false;
      el.addEventListener('canplay', () => { if (closed) return; ok[k] = true; if (!dur && el.duration && isFinite(el.duration)) dur = el.duration; refresh(); paint(); });
      el.addEventListener('loadedmetadata', () => { if (!dur && isFinite(el.duration)) { dur = el.duration; paint(); } });
      el.addEventListener('error', () => {
        if (closed) return;
        // A server without CORS headers fails the crossOrigin request: play it plainly, without the cross-fade graph.
        if (!retried && !ctx) { retried = true; noGraph = true; el.removeAttribute('crossorigin'); el.src = s.url; el.load(); return; }
        dead[k] = true; ok[k] = false; refresh();
      });
      el.addEventListener('ended', () => { if (el === master()) { pause(); pos = dur; paint(); } });
      el.src = s.url;
    }
    els.a.muted = cur !== 'a';
    els.b.muted = cur !== 'b';

    function graph() {
      if (ctx || noGraph) return;
      try {
        ctx = new AudioContext({ latencyHint: 'interactive' });
        for (const k of ['a', 'b']) {
          if (dead[k]) continue;
          const n = ctx.createMediaElementSource(els[k]);
          const gn = ctx.createGain();
          gn.gain.value = k === cur ? 1 : 0;
          n.connect(gn).connect(ctx.destination);
          gains[k] = gn;
          els[k].muted = false;
        }
      } catch (e) {
        console.warn('A/B graph unavailable', e);
        noGraph = true;
      }
    }
    const curves = (() => {
      const n = 24;
      const up = new Float32Array(n);
      const down = new Float32Array(n);
      for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * Math.PI / 2; up[i] = Math.sin(x); down[i] = Math.cos(x); }
      return { up, down };
    })();
    function gainTo(k, on, fadeSec) {
      const gn = gains[k];
      if (!gn) { els[k].muted = !on; return; }
      const p = gn.gain;
      const now = ctx.currentTime;
      try {
        if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(now); else p.cancelScheduledValues(now);
        if (fadeSec) p.setValueCurveAtTime(on ? curves.up : curves.down, now + 0.002, fadeSec);
        else p.setValueAtTime(on ? 1 : 0, now);
      } catch {
        p.cancelScheduledValues(0);
        p.value = on ? 1 : 0;
      }
    }

    const fmtT = (t) => listenClock(dur)(t);
    function now() { const m = master(); return playing && m ? m.currentTime : pos; }
    function paint() {
      const t = now();
      const f = dur ? clamp(t / dur, 0, 1) : 0;
      stage.style.setProperty('--p', f.toFixed(5));
      headEl.style.transform = `translate3d(${(f * waveW).toFixed(1)}px, 0, 0)`;
      clockEl.innerHTML = `<b>${S.digits(fmtT(t))}</b> of ${fmtT(dur)}`;
      stage.setAttribute('aria-valuemax', dur.toFixed(1));
      stage.setAttribute('aria-valuenow', t.toFixed(1));
      stage.setAttribute('aria-valuetext', U.clock(t));
    }
    function loop(ts) {
      raf = 0;
      if (!playing || closed) return;
      paint();
      // Lockstep: the silent element follows the audible one; it's re-synced while nobody can hear it.
      if (ts - lastSync > 250) {
        lastSync = ts;
        const m = master();
        const o = m === els.a ? els.b : els.a;
        const ko = o === els.a ? 'a' : 'b';
        if (m && ok[ko] && o.paused) { o.currentTime = m.currentTime; o.play().catch(() => {}); }   // it just became ready
        else if (m && ok[ko] && !o.seeking && Math.abs(o.currentTime - m.currentTime) > 0.045) o.currentTime = m.currentTime;
      }
      raf = requestAnimationFrame(loop);
    }
    async function play() {
      if (playing || closed) return;
      const m = master();
      if (!m) return;
      graph();
      if (ctx && ctx.state === 'suspended') { try { await ctx.resume(); } catch { /* plays anyway */ } }
      if (pos >= dur - 0.05) pos = 0;
      for (const k of ['a', 'b']) {
        if (!ok[k]) continue;
        if (Math.abs(els[k].currentTime - pos) > 0.03) els[k].currentTime = pos;
      }
      playing = true;
      setPlayIcon();
      await Promise.allSettled(['a', 'b'].filter((k) => ok[k]).map((k) => els[k].play()));
      if (!raf) raf = requestAnimationFrame(loop);
    }
    function pause() {
      if (!playing) return;
      pos = now();
      playing = false;
      for (const k of ['a', 'b']) els[k].pause();
      cancelAnimationFrame(raf); raf = 0;
      setPlayIcon();
      paint();
    }
    function setPlayIcon() {
      playBtn.innerHTML = S.icon(playing ? 'pause' : 'play', playing ? '' : 'play');
      const l = playing ? 'Pause (Space)' : 'Play (Space)';
      playBtn.setAttribute('aria-label', l);
      playBtn.title = l;
    }
    function seekTo(t) {
      t = clamp(t, 0, dur || 0);
      pos = t;
      for (const k of ['a', 'b']) if (ok[k] || !dead[k]) { try { els[k].currentTime = t; } catch { /* not ready */ } }
      paint();
    }
    function choose(k, quiet) {
      if (k === cur || dead[k] || (!ok[k] && side[k].transcoded)) return;
      const prev = cur;
      cur = k;
      if (!quiet) picked = true;
      groove.pick(btn[k]);
      stage.classList.toggle('on-b', k === 'b');
      if (playing) {
        const m = els[k];
        const o = els[prev];
        if (ok[k] && Math.abs(m.currentTime - o.currentTime) > 0.04) m.currentTime = o.currentTime;
        if (m.paused && ok[k]) m.play().catch(() => {});
      }
      const fadeSec = playing && ctx ? 0.03 : 0;
      gainTo(k, true, fadeSec);
      gainTo(prev, false, fadeSec);
      if (!quiet) paint();
    }

    // ── the waveform: decode the smaller playable file at 8 kHz, peak per bar ──
    let waveW = 0;
    let peaks = null;
    const ac = new AbortController();
    async function decodeWave() {
      const cands = ['b', 'a'].filter((k) => side[k].url && side[k].playable !== false && !side[k].transcoded)
        .sort((x, y) => (side[x].size || 0) - (side[y].size || 0));
      for (const k of cands) {
        if ((side[k].size || 0) > 160e6) continue;
        try {
          const r = await fetch(side[k].url, { signal: ac.signal });
          if (!r.ok) continue;
          const buf = await r.arrayBuffer();
          if (closed) return;
          const oc = new OfflineAudioContext(1, 1, 8000);
          const ab = await oc.decodeAudioData(buf);
          if (closed) return;
          const n = 2000;
          const p = new Float32Array(n);
          const len = ab.length;
          for (let c = 0; c < ab.numberOfChannels; c++) {
            const d = ab.getChannelData(c);
            for (let i = 0; i < n; i++) {
              const a0 = Math.floor((i * len) / n);
              const a1 = Math.max(a0 + 1, Math.floor(((i + 1) * len) / n));
              let m = 0;
              for (let q = a0; q < a1; q++) { const v = d[q] < 0 ? -d[q] : d[q]; if (v > m) m = v; }
              if (m > p[i]) p[i] = m;
            }
          }
          if (!dur) dur = ab.duration;
          peaks = p;
          drawWave();
          wave.classList.remove('flat');
          refresh();
          return;
        } catch (e) {
          if (e.name === 'AbortError' || closed) return;
        }
      }
    }
    function drawWave() {
      const r = wave.getBoundingClientRect();
      waveW = r.width;
      if (!peaks || !r.width) return;
      const k = Math.min(2, devicePixelRatio || 1);
      const c = document.createElement('canvas');
      c.width = Math.round(r.width * k);
      c.height = Math.round(r.height * k);
      const g2 = c.getContext('2d');
      g2.fillStyle = '#fff';
      const bar = 2 * k;
      const gap = 1.5 * k;
      const n = Math.floor((c.width + gap) / (bar + gap));
      let max = 0;
      for (const v of peaks) if (v > max) max = v;
      max = max || 1;
      const mid = c.height / 2;
      for (let i = 0; i < n; i++) {
        const a0 = Math.floor((i * peaks.length) / n);
        const a1 = Math.max(a0 + 1, Math.floor(((i + 1) * peaks.length) / n));
        let m = 0;
        for (let q = a0; q < a1; q++) if (peaks[q] > m) m = peaks[q];
        const h = Math.max(1.5 * k, Math.pow(m / max, 0.75) * (c.height - 2 * k));
        const x = i * (bar + gap);
        g2.beginPath();
        g2.roundRect(x, mid - h / 2, bar, h, bar / 2);
        g2.fill();
      }
      wave.style.setProperty('--wave', `url(${c.toDataURL()})`);
    }

    // ── pointer: seek on the stage, A/B and play keys ──
    const tAt = (e) => { const r = wave.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * (dur || 0); };
    let scrub = null;
    let seekT = 0;
    stage.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      scrub = e.pointerId;
      stage.setPointerCapture(e.pointerId);
      seekTo(tAt(e));
    });
    stage.addEventListener('pointermove', (e) => {
      const r = wave.getBoundingClientRect();
      ghost.style.transform = `translate3d(${clamp(e.clientX - r.left, 0, r.width).toFixed(1)}px, 0, 0)`;
      if (scrub !== e.pointerId) return;
      const t = tAt(e);
      pos = t;
      if (!playing) paint();
      else { stage.style.setProperty('--p', (t / dur).toFixed(5)); headEl.style.transform = `translate3d(${((t / dur) * waveW).toFixed(1)}px, 0, 0)`; }
      clearTimeout(seekT);
      seekT = setTimeout(() => seekTo(t), 40);
    });
    const end = (e) => { if (scrub === e.pointerId) { scrub = null; clearTimeout(seekT); seekTo(tAt(e)); } };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', () => { scrub = null; });
    playBtn.addEventListener('click', () => (playing ? pause() : play()));
    $('.ab-groove').addEventListener('click', (e) => { const b = e.target.closest('button[data-k]'); if (b) choose(b.dataset.k); });

    const ro = new ResizeObserver(() => { const w = wave.getBoundingClientRect().width; if (w && Math.abs(w - waveW) > 0.5) { drawWave(); waveW = w; paint(); } groove.relayout(); });
    ro.observe(wave);
    const unwatch = watchJob(id);
    if (dead.b && !dead.a) cur = 'a';
    stage.classList.toggle('on-b', cur === 'b');
    refresh();
    paint();
    decodeWave();

    return {
      title: j?.name || 'Compare',
      titleTip: titleTip(j),
      sub: 'Switch while it plays. Both stay at the same moment.',
      actions: head.keys,
      body,
      size: 'auto',
      cls: 'sh-compare sh-ab',
      onShown() { groove.pick(btn[cur], false); },
      onResize() { groove.relayout(); },
      onKey(e, typing) {
        if (typing) return false;
        const k = e.key;
        const t = document.activeElement;
        if (e.code === 'Space') {
          if (S.ownsSpace(t)) return false;   // a focused key (play, A, B, Copy file…) takes Space itself
          if (!e.repeat) (playing ? pause() : play());
          return true;
        }
        if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'c' && !String(getSelection())) { head.copy(); return true; }
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        if (k === 'a' || k === 'A') { choose('a'); return true; }
        if (k === 'b' || k === 'B') { choose('b'); return true; }
        // Tab switches sides only while focus is in the player (the waveform, the play key, the A/B keys); anywhere
        // else it moves focus, so the header keys stay reachable. Shift+Tab always moves focus.
        if (k === 'Tab' && !e.shiftKey && (t === stage || t === playBtn || t?.closest?.('.ab-groove'))) { choose(other(cur)); return true; }
        const step = e.shiftKey ? 1 : 5;
        if (k === 'ArrowLeft') { seekTo(now() - step); return true; }
        if (k === 'ArrowRight') { seekTo(now() + step); return true; }
        if (k === 'Home') { seekTo(0); return true; }
        if (k === 'End') { seekTo(dur); return true; }
        return false;
      },
      onClose() {
        closed = true;
        ac.abort();
        playing = false;
        cancelAnimationFrame(raf);
        clearTimeout(seekT);
        ro.disconnect();
        unwatch();
        head.stop();
        // fade out instead of cutting off mid-wave, then let the media go
        if (ctx) for (const k of ['a', 'b']) gainTo(k, false, 0.03);
        setTimeout(() => {
          for (const el of Object.values(els)) { el.pause(); el.removeAttribute('src'); el.load(); }
          ctx?.close().catch(() => {});
        }, ctx ? 60 : 0);
      },
      _test: { get state() { return { cur, playing, pos: now(), a: els.a.currentTime, b: els.b.currentTime, ok: { ...ok }, dead: { ...dead }, graph: !!ctx, gains: { a: gains.a?.gain.value, b: gains.b?.gain.value }, muted: { a: els.a.muted, b: els.b.muted }, dur, peaks: !!peaks }; } },
    };
  }

  window.Sheets.openCompare = openCompare;
})();
