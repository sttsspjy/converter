/* Trim: pick the part of a video to keep, before it converts.

   The source plays in a <video> (or, when WebView2 can't play it, still frames from api.frame stand in). Under it,
   the queue's vocabulary: the kept span is raw material between two handles, the parts cut off are hatched like a
   hollow, and a filmstrip below shows where you are. Handles follow the pointer 1:1, spring (snappy) when you click
   the track or type a time, keep at least 0.1 s apart, and ← → nudge the focused one by a frame (Shift: a second).
   Start/End fields take "1:12.5" or "72.5", "Use current" takes the playhead, "Use whole video" resets, Apply calls
   api.set_trim(id, start, end). The media is released when the sheet closes. */
'use strict';
(() => {
  const ui = () => window.Sheets.ui;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const GAP = 0.1;

  function openTrim(id) {
    const S = ui();
    const j = S.job(id);
    const dur = +(j?.info?.duration) || 0;
    if (!j || !(dur > 0)) { S.toast(j ? "This file has no length to trim." : 'That file is no longer in the list.'); return; }
    window.Sheets.present(trimSheet(id, j, dur));
  }

  function trimSheet(id, j, dur) {
    const S = ui();
    const fps = j.info.fps > 0 ? +j.info.fps : 30;
    const frame = 1 / fps;
    const total = U.clock(dur);   // same precision as the length beside it
    const T = {
      a: clamp(j.trim?.[0] ?? 0, 0, dur),
      b: clamp(j.trim?.[1] ?? dur, 0, dur),
      cursor: 0,
    };
    if (T.b - T.a < GAP) { T.a = 0; T.b = dur; }
    T.cursor = T.a;

    const body = U.el(`<div class="trim" style="display:flex;flex-direction:column;flex:1;min-height:0">
      <div class="tr-stage cold">
        <video preload="auto" playsinline disablepictureinpicture disableremoteplayback></video>
        <img alt="" hidden>
        <div class="tr-ph"><img alt=""></div>
        <div class="tr-ctl"><button type="button" class="pp" aria-label="Play (Space)" title="Play (Space)">${S.icon('play', 'play')}</button><span class="now">${S.digits('0:00.0')}</span></div>
        <div class="cmp-tag wait" role="status">Loading the video…</div>
      </div>
      <div class="tr-rail">
        <div class="tr-track" title="Click to move the nearest handle here">
          <span class="hollow l"></span><span class="hollow r"></span><span class="kept"></span>
          <span class="stop l"></span><span class="stop r"></span>
          <button type="button" class="tr-h a" role="slider" aria-label="Start" title="Start (Left and Right arrows nudge it)"></button>
          <button type="button" class="tr-h b" role="slider" aria-label="End" title="End (Left and Right arrows nudge it)"></button>
        </div>
        <div class="tr-film" title="Click or drag to look at a moment"><div class="sh-tiles"></div><span class="shade l"></span><span class="shade r"></span></div>
        <span class="sh-head-mark"></span>
      </div>
      <div class="tr-fields">
        <label for="tr-start">Start</label>
        <input id="tr-start" class="tr-well" spellcheck="false" autocomplete="off" inputmode="decimal">
        ${S.key('Use current', { cls: 'small', attrs: 'data-use="a"', title: 'Start where the playhead is' })}
        <span class="len"></span>
        ${S.key('Use current', { cls: 'small', attrs: 'data-use="b"', title: 'End where the playhead is' })}
        <input id="tr-end" class="tr-well" spellcheck="false" autocomplete="off" inputmode="decimal">
        <label for="tr-end">End</label>
      </div>
      <div class="tr-foot">
        ${S.key('Use whole video', { cls: 'flat', attrs: 'data-act="whole"' })}
        <span class="spacer"></span>
        ${S.key('Cancel', { attrs: 'data-act="cancel"' })}
        ${S.key('Apply', { cls: 'press', attrs: 'data-act="apply"' })}
      </div>
    </div>`);
    const $ = (s) => body.querySelector(s);
    const video = $('video');
    const still = $('.tr-stage > img');
    const stageEl = $('.tr-stage');
    const ph = $('.tr-ph');
    const ctl = $('.tr-ctl');
    const pp = $('.tr-ctl .pp');
    const nowEl = $('.tr-ctl .now');
    const waitTag = $('.tr-stage .cmp-tag.wait');
    const rail = $('.tr-rail');
    const trackEl = $('.tr-track');
    const filmEl = $('.tr-film');
    const head = $('.tr-rail .sh-head-mark');
    const hA = $('.tr-h.a');
    const hB = $('.tr-h.b');
    const inA = $('#tr-start');
    const inB = $('#tr-end');
    const lenEl = $('.tr-fields .len');
    const applyBtn = $('[data-act="apply"]');
    const wholeBtn = $('[data-act="whole"]');
    // until the first frame shows: the job's thumbnail, softened, over the (still empty) video
    if (j.thumb) ph.firstElementChild.src = j.thumb;
    else ph.hidden = true;
    const ready = () => { if (stageEl.classList.contains('cold')) { stageEl.classList.remove('cold'); setTimeout(() => ph.remove(), 400); } };

    // ── the handles: springs in fractions of the duration, feeding --a/--b on the rail ──
    const fa = Motion.value(T.a / dur);
    const fb = Motion.value(T.b / dur);
    const draw = () => { rail.style.setProperty('--a', fa.x.toFixed(5)); rail.style.setProperty('--b', fb.x.toFixed(5)); };
    fa.on(draw); fb.on(draw);

    function fields() {
      if (document.activeElement !== inA) inA.value = U.clock(T.a);
      if (document.activeElement !== inB) inB.value = U.clock(T.b);
      const whole = T.a <= 0.05 && T.b >= dur - 0.05;
      lenEl.innerHTML = whole ? `Keeping all <b>${total}</b>` : `Keeping <b>${S.digits(U.clock(T.b - T.a))}</b> of ${total}`;
      wholeBtn.disabled = whole;
      for (const [h, v, l] of [[hA, T.a, 'Start'], [hB, T.b, 'End']]) {
        h.setAttribute('aria-valuemin', '0');
        h.setAttribute('aria-valuemax', dur.toFixed(2));
        h.setAttribute('aria-valuenow', v.toFixed(2));
        h.setAttribute('aria-valuetext', `${l} ${U.clock(v)}`);
      }
    }
    /** Move a handle. how: 'follow' (1:1 with the pointer), 'spring' (snappy), 'set'. */
    function setEdge(which, t, how = 'spring') {
      if (which === 'a') T.a = clamp(t, 0, T.b - GAP);
      else T.b = clamp(t, T.a + GAP, dur);
      const v = which === 'a' ? T.a : T.b;
      const s = which === 'a' ? fa : fb;
      if (how === 'follow') s.follow(v / dur);
      else if (how === 'set') s.set(v / dur);
      else s.to(v / dur, 'snappy');
      fields();
      return v;
    }
    draw();
    fields();

    // ── the preview: <video>, or frames when it can't play ──
    let frames = false;
    let closed = false;
    let frameT = 0;
    let frameReq = 0;
    let raf = 0;
    let stopAt = null;     // pause at the end of the kept span when playing inside it
    let strip = null;
    function useFrames() {
      if (frames || closed) return;
      frames = true;
      video.hidden = true;
      still.hidden = false;
      ctl.classList.add('frames');
      waitTag.textContent = 'This video can’t play here, so you see still frames.';
      showFrame(T.cursor, 0);
    }
    function showFrame(t, delay = 90) {
      T.cursor = t;
      paintHead();
      clearTimeout(frameT);
      frameT = setTimeout(async () => {
        const n = ++frameReq;
        strip?.hold(true);
        try {
          const uri = await S.call('frame', id, t);
          if (!uri || closed || n !== frameReq) return;
          // decode first, so the last frame stays up until the next one is ready
          const img = new Image();
          img.src = uri;
          await img.decode();
          if (closed || n !== frameReq) return;
          still.src = uri;
          ready();
        } catch { /* keep the last frame */ } finally { if (n === frameReq) strip?.hold(false); }
      }, delay);
    }
    function seekTo(t, delay) {
      t = clamp(t, 0, dur);
      if (frames) { showFrame(t, delay); return; }
      T.cursor = t;
      try { video.currentTime = t; } catch { /* not ready yet */ }
      paintHead();
    }
    const cursor = () => (frames ? T.cursor : video.currentTime || T.cursor);
    function paintHead() {
      const t = cursor();
      head.style.left = `${clamp(t / dur, 0, 1) * 100}%`;
      nowEl.innerHTML = S.digits(U.clock(t));
    }
    function tick() {
      raf = 0;
      if (closed || video.paused) return;
      if (stopAt != null && video.currentTime >= stopAt) { video.pause(); video.currentTime = stopAt; stopAt = null; }
      paintHead();
      raf = requestAnimationFrame(tick);
    }
    function setPP() {
      const playing = !video.paused;
      pp.innerHTML = S.icon(playing ? 'pause' : 'play', playing ? '' : 'play');
      const l = playing ? 'Pause (Space)' : 'Play (Space)';
      pp.setAttribute('aria-label', l);
      pp.title = l;
    }
    function toggle() {
      if (frames) return;
      if (video.paused) {
        // play the kept span: from the start handle if the playhead is outside it, stopping at the end handle
        const t = video.currentTime;
        if (t < T.a - 0.01 || t >= T.b - 0.02) video.currentTime = T.a;
        stopAt = T.b;
        video.play().catch(() => {});
      } else video.pause();
    }
    video.addEventListener('play', () => { setPP(); if (!raf) raf = requestAnimationFrame(tick); });
    video.addEventListener('pause', () => { setPP(); paintHead(); });
    // the first decoded frame (at the start handle, not mid-seek) takes the placeholder away
    const loaded = () => { if (!frames && video.readyState >= 2 && !video.seeking) ready(); paintHead(); };
    for (const ev of ['loadeddata', 'canplay', 'seeked', 'timeupdate']) video.addEventListener(ev, loaded);
    const onFrame = () => { if (closed || frames) return; if (video.seeking) video.requestVideoFrameCallback(onFrame); else ready(); };
    video.addEventListener('error', () => { if (!closed && video.getAttribute('src')) useFrames(); });
    pp.addEventListener('click', toggle);
    video.addEventListener('click', toggle);
    const urlP = S.call('media_url', id);
    (async () => {
      const url = await urlP;
      if (closed) return;
      if (!url) { useFrames(); return; }
      video.src = url;
      video.requestVideoFrameCallback?.(onFrame);
      try { video.currentTime = T.a; } catch { /* set once metadata loads */ }
      video.addEventListener('loadedmetadata', () => { if (Math.abs(video.currentTime - T.cursor) > 0.05) video.currentTime = T.cursor; }, { once: true });
    })();

    // ── pointer: handles follow 1:1, a click on the track springs the nearest handle, the film scrubs ──
    const at = (e) => { const r = trackEl.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * dur; };
    let drag = null;
    function grab(e, which, mode) {
      e.preventDefault();
      if (!video.paused) video.pause();
      const el = which === 'a' ? hA : hB;
      const tNow = which === 'a' ? T.a : T.b;
      drag = { id: e.pointerId, which, mode, off: mode === 'handle' ? at(e) - tNow : 0, el };
      e.currentTarget.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      el.focus({ preventScroll: true });
      if (mode === 'track') seekTo(setEdge(which, at(e), 'spring'), 40);
    }
    hA.addEventListener('pointerdown', (e) => { if (!e.button) { e.stopPropagation(); grab(e, 'a', 'handle'); } });
    hB.addEventListener('pointerdown', (e) => { if (!e.button) { e.stopPropagation(); grab(e, 'b', 'handle'); } });
    trackEl.addEventListener('pointerdown', (e) => {
      if (e.button || e.target.closest('.tr-h')) return;
      const t = at(e);
      grab(e, Math.abs(t - T.a) <= Math.abs(t - T.b) ? 'a' : 'b', 'track');
    });
    const move = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const t = at(e) - drag.off;
      // a click on the track springs; once the handle has caught up it follows 1:1
      if (drag.mode === 'track') {
        const s = drag.which === 'a' ? fa : fb;
        if (Math.abs(s.x - s.target) * trackEl.clientWidth < 1.5) drag.mode = 'handle';
        seekTo(setEdge(drag.which, t, drag.mode === 'handle' ? 'follow' : 'spring'), 60);
      } else seekTo(setEdge(drag.which, t, 'follow'), 60);
    };
    const up = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag.el.classList.remove('dragging');
      drag = null;
    };
    for (const el of [hA, hB, trackEl]) {
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    }
    let scrub = null;
    const filmAt = (e) => { const r = filmEl.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * dur; };
    filmEl.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      scrub = e.pointerId;
      filmEl.setPointerCapture(e.pointerId);
      if (!video.paused) video.pause();
      seekTo(filmAt(e), 0);
    });
    filmEl.addEventListener('pointermove', (e) => { if (scrub === e.pointerId) seekTo(filmAt(e), 60); });
    filmEl.addEventListener('pointerup', (e) => { if (scrub === e.pointerId) { scrub = null; seekTo(filmAt(e), 0); } });
    filmEl.addEventListener('pointercancel', () => { scrub = null; });

    // ── fields and keys ──
    function shake(el) {
      if (Motion.reduced) return;
      el.animate([{ translate: '0' }, { translate: '-6px' }, { translate: '6px' }, { translate: '-6px' }, { translate: '6px' }, { translate: '0' }], { duration: 360, easing: 'ease-in-out' });
    }
    /** Takes the typed time; false (with a shake, and the old value back) when it doesn't read as a time. */
    function commit(which) {
      const input = which === 'a' ? inA : inB;
      const t = U.parseClock(input.value);
      if (t == null || !String(input.value).trim()) { shake(input); input.value = U.clock(which === 'a' ? T.a : T.b); return false; }
      seekTo(setEdge(which, t, 'spring'), 0);
      input.value = U.clock(which === 'a' ? T.a : T.b);
      return true;
    }
    for (const [input, which] of [[inA, 'a'], [inB, 'b']]) {
      input.addEventListener('change', () => commit(which));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(which); input.select(); } });
      input.addEventListener('focus', () => input.select());
    }
    body.querySelectorAll('[data-use]').forEach((b) => b.addEventListener('click', () => {
      const w = b.dataset.use;
      setEdge(w, cursor(), 'spring');
    }));
    const apply = () => {
      // a time still being typed counts (Ctrl+Enter from a field): take it first, and stay if it isn't a time
      const f = document.activeElement;
      if ((f === inA || f === inB) && !commit(f === inA ? 'a' : 'b')) return;
      S.call('set_trim', id, +T.a.toFixed(3), +T.b.toFixed(3));
      window.Sheets.close();
    };
    wholeBtn.addEventListener('click', () => {
      setEdge('a', 0); setEdge('b', dur); seekTo(0, 0);
      // the key just disabled itself; keep focus in the sheet rather than letting it fall to the page
      if (document.activeElement === wholeBtn || document.activeElement === document.body) applyBtn.focus({ preventScroll: true });
    });
    $('[data-act="cancel"]').addEventListener('click', () => window.Sheets.close());
    applyBtn.addEventListener('click', apply);

    // ── the filmstrip, once the sheet has arrived ──
    function startStrip() {
      if (strip || closed) return;
      const w = filmEl.clientWidth;
      const aspect = j.info.width && j.info.height ? j.info.width / j.info.height : 16 / 9;
      const count = clamp(Math.round(w / (40 * aspect)), 4, 16);
      // tiles from a hidden copy of the video, seeked tile by tile (about 0.1 s each, no ffmpeg run); from the
      // backend, three at a time, when the video can't play here
      grabber = frames ? null : S.videoGrabber(urlP);
      strip = S.filmstrip($('.tr-film .sh-tiles'), { count, duration: dur, aspect, grab: grabber?.grab, workers: 3, src: (t) => S.call('frame', id, t) });
    }
    let grabber = null;

    // leave if the job goes away or starts converting
    let off = null;
    try {
      off = window.App?.onJobs?.(() => {
        const jj = S.job(id);
        if (!jj || jj.status === 'queued' || jj.status === 'running') window.Sheets.close();
      });
    } catch { off = null; }

    paintHead();
    return {
      title: `Trim ${j.name}`,
      titleTip: j.path || j.name,
      actions: [],
      body,
      size: 'full',
      cls: 'sh-trim',
      onShown: startStrip,
      onKey(e, typing) {
        const k = e.key;
        if ((e.ctrlKey || e.metaKey) && k === 'Enter') { apply(); return true; }
        if (typing) return false;
        const a = document.activeElement;
        if (k === 'Enter' && !(a?.tagName === 'BUTTON' && !a.classList.contains('tr-h'))) { apply(); return true; }
        // Space plays, unless the focused key uses Space itself (Cancel, Use current…); the handles don't
        if (e.code === 'Space') {
          if (S.ownsSpace(a) && !a.classList.contains('tr-h')) return false;
          if (!e.repeat) toggle();
          return true;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        const step = e.shiftKey ? 1 : frame;
        const h = a === hA ? 'a' : a === hB ? 'b' : null;
        if (k === 'ArrowLeft' || k === 'ArrowRight') {
          const d = k === 'ArrowLeft' ? -step : step;
          if (h) seekTo(setEdge(h, (h === 'a' ? T.a : T.b) + d, 'spring'), 60);
          else { if (!video.paused) video.pause(); seekTo(cursor() + d, 60); }
          return true;
        }
        if (h && (k === 'Home' || k === 'End')) { seekTo(setEdge(h, k === 'Home' ? 0 : dur, 'spring'), 0); return true; }
        return false;
      },
      onClose() {
        closed = true;
        cancelAnimationFrame(raf);
        clearTimeout(frameT);
        strip?.stop();
        try { off?.(); } catch { /* ignore */ }
        fa.stop(); fb.stop();
        // release the file: stop streaming it from the media server
        video.pause();
        video.removeAttribute('src');
        video.load();
        grabber?.release();
      },
      _test: { get state() { return { a: T.a, b: T.b, fa: fa.x, fb: fb.x, cursor: cursor(), frames, paused: video.paused, src: video.getAttribute('src'), strip: grabber?.used ? 'video' : 'frames' }; } },
    };
  }

  window.Sheets.openTrim = openTrim;
})();
