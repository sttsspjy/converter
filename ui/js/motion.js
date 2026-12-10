/* Motion: physical springs for the whole UI.

   Every animated value is a spring (mass 1) described the way SwiftUI does: `response` (seconds per oscillation)
   and `damping` (1 = critically damped, < 1 overshoots). All running springs share one requestAnimationFrame loop.
   A spring can be retargeted at any moment and keeps its current position and velocity, so motion never restarts
   or jumps when the user changes their mind halfway.

     const x = Motion.value(0).on((v) => el.style.transform = `translateX(${v}px)`);
     x.to(240, 'snappy');            // animate
     x.to(80);                       // retarget mid-flight, velocity carried over
     x.to(0, 'sheet', { v: 1800 });  // start with a fling velocity (units per second)
     await x.done();                 // resolves once it settles on the current target
     x.set(0);                       // jump, no animation

   Reduced motion (Windows "Animation effects" off, or <html data-still> for screenshots): springs jump straight to
   their target. Pass { essential: true } to keep a short critically damped move instead (for things whose motion
   carries meaning, e.g. a sheet appearing).

   Also here: Motion.animate (one-shot), Motion.flip (layout changes), Motion.tracker (pointer velocity for flings),
   Motion.rubber (iOS-style rubber banding), Motion.count (numbers that count to a new value), Motion.css (a preset
   sampled into a CSS linear() easing). */
'use strict';
(() => {
  const PRESETS = {
    snappy: { response: 0.30, damping: 0.78 },   // keys, groove caps, switches, handles
    smooth: { response: 0.42, damping: 1.00 },   // layout, progress glide, rows making room
    settle: { response: 0.55, damping: 0.62 },   // the payoff: a pressed slab landing, one visible overshoot
    sheet:  { response: 0.48, damping: 0.88 },   // sheets presenting and dismissing
    toast:  { response: 0.36, damping: 0.82 },   // toasts
    gentle: { response: 0.70, damping: 1.00 },   // slow re-scales of the whole queue
  };
  const ESSENTIAL = { response: 0.22, damping: 1 };
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  const reduced = () => mq.matches || document.documentElement.hasAttribute('data-still');

  function params(opts) {
    if (!opts) return PRESETS.smooth;
    if (typeof opts === 'string') return PRESETS[opts] || PRESETS.smooth;
    if (opts.preset) return { ...(PRESETS[opts.preset] || PRESETS.smooth), ...opts };
    return { ...PRESETS.smooth, ...opts };
  }

  // ── the shared loop ────────────────────────────────────────────────────
  const running = new Set();
  let raf = 0;
  let last = 0;
  function frame(now) {
    // Clamp the step so a hidden or stalled window resumes smoothly instead of teleporting.
    const dt = Math.min(1 / 30, Math.max(0, (now - last) / 1000));
    last = now;
    for (const s of running) s._step(dt);
    raf = running.size ? requestAnimationFrame(frame) : 0;
  }
  function wake() {
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }

  class Spring {
    constructor(x = 0, opts) {
      this.x = x;
      this.v = 0;
      this.target = x;
      this.subs = [];
      this.waiters = [];
      this.config(opts);
    }
    config(opts) {
      const p = params(opts);
      const w = (2 * Math.PI) / Math.max(0.01, p.response);
      this.k = w * w;                       // stiffness
      this.c = 2 * p.damping * w;           // damping coefficient
      this.essential = !!p.essential;
      return this;
    }
    on(fn) { this.subs.push(fn); fn(this.x, this.v); return this; }
    emit() { for (const fn of this.subs) fn(this.x, this.v); }

    /** Animate to `target`.
        to(target)                          keep the current spring
        to(target, 'snappy')                switch preset
        to(target, 'sheet', { v: 1800 })    preset plus extras
        to(target, { response, damping, v, essential, precision })   */
    to(target, opts, extra) {
      let o = {};
      if (typeof opts === 'string') { this.config(opts); o = extra || {}; }
      else if (opts && typeof opts === 'object') {
        if (opts.preset || opts.response || opts.damping) this.config(opts);
        o = opts;
      }
      if (o.v !== undefined) this.v = o.v;
      this.target = target;
      if (reduced()) {
        if (o.essential || this.essential) { const p = ESSENTIAL; const w = (2 * Math.PI) / p.response; this.k = w * w; this.c = 2 * w; this.v = 0; }
        else return this.set(target);
      }
      // Rest when within a small fraction of the distance left to travel (and never coarser than 0.25 px).
      this.eps = o.precision ?? Math.min(0.25, Math.max(1e-5, Math.abs(target - this.x) * 5e-4));
      if (this.x === target && this.v === 0) { this._settle(); return this; }
      running.add(this);
      wake();
      return this;
    }
    /** Jump to `x` with no velocity, cancelling any motion. */
    set(x) {
      this.x = this.target = x;
      this.v = 0;
      running.delete(this);
      this.emit();
      this._settle();
      return this;
    }
    /** Move the value directly (e.g. following a finger); keeps the spring idle. */
    follow(x, v = 0) { this.x = this.target = x; this.v = v; running.delete(this); this.emit(); return this; }
    stop() { running.delete(this); this.target = this.x; this.v = 0; this._settle(); return this; }
    get moving() { return running.has(this); }
    done() { return this.moving ? new Promise((r) => this.waiters.push(r)) : Promise.resolve(); }
    _settle() { const w = this.waiters; this.waiters = []; w.forEach((r) => r()); }
    _step(dt) {
      // Semi-implicit Euler in 4 sub-steps: stable for every preset here at 30–240 fps.
      const n = 4;
      const h = dt / n;
      for (let i = 0; i < n; i++) {
        const a = this.k * (this.target - this.x) - this.c * this.v;
        this.v += a * h;
        this.x += this.v * h;
      }
      if (Math.abs(this.target - this.x) < this.eps && Math.abs(this.v) < this.eps * 20) {
        this.x = this.target;
        this.v = 0;
        running.delete(this);
        this.emit();
        this._settle();
        return;
      }
      this.emit();
    }
  }

  /** One-shot animation from `from` to `to`; returns the spring (retargetable). */
  function animate(from, to, opts = {}) {
    if (typeof opts === 'string') opts = { preset: opts };
    const s = new Spring(from, opts);
    if (opts.onUpdate) s.on(opts.onUpdate);
    s.to(to, { essential: opts.essential, precision: opts.precision, v: opts.v ?? 0 });
    if (opts.onDone) s.done().then(opts.onDone);
    return s;
  }

  /** FLIP: measure `els`, run `mutate()` (which changes layout), then spring each element from where it was to
      where it now is. Works mid-flight: an element already moving keeps its current offset and velocity.
      Offsets are written to the `translate` property, so `transform` stays free for other effects. */
  function flip(els, mutate, preset = 'smooth') {
    els = [...els].filter(Boolean);
    const first = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
    mutate();
    for (const el of els) {
      if (!el.isConnected) continue;
      const a = first.get(el);
      const b = el.getBoundingClientRect();
      const dx = a.left - b.left;
      const dy = a.top - b.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      let f = el._flip;
      if (!f) {
        f = el._flip = { x: new Spring(0), y: new Spring(0) };
        const apply = () => { el.style.translate = f.x.x || f.y.x ? `${f.x.x}px ${f.y.x}px` : ''; };
        f.x.on(apply); f.y.on(apply);
      }
      f.x.follow(f.x.x + dx, f.x.v);
      f.y.follow(f.y.x + dy, f.y.v);
      f.x.to(0, preset);
      f.y.to(0, preset);
    }
  }

  /** Pointer velocity over the last ~100 ms, for flings. tracker.add(x, y) on every move; tracker.velocity(). */
  function tracker() {
    let pts = [];
    return {
      reset() { pts = []; },
      add(x, y, t = performance.now()) {
        pts.push({ x, y, t });
        while (pts.length > 2 && t - pts[0].t > 100) pts.shift();
      },
      velocity() {
        if (pts.length < 2) return { x: 0, y: 0 };
        const a = pts[0];
        const b = pts[pts.length - 1];
        const dt = Math.max(1, b.t - a.t) / 1000;
        if (performance.now() - b.t > 80) return { x: 0, y: 0 };   // the pointer stopped before release
        return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
      },
    };
  }

  /** iOS-style rubber band: how far content moves when dragged `d` past its edge, given the container size. */
  function rubber(d, size, c = 0.55) {
    const s = Math.sign(d);
    const x = Math.abs(d);
    return s * (1 - 1 / ((x * c) / Math.max(1, size) + 1)) * size;
  }

  /** Count a number shown in `el` to `to`, formatting each frame with `fmt(n)`. Retargets if called again. */
  function count(el, to, fmt, preset = 'smooth') {
    let s = el._count;
    if (!s) {
      const start = Number(el.dataset.n ?? to);
      s = el._count = new Spring(start);
      s.on((v) => { el.dataset.n = v; el.textContent = s._fmt(v); });
    }
    s._fmt = fmt;
    s.to(to, preset);
    if (!s.moving) el.textContent = fmt(to);
    return s;
  }

  /** A preset sampled into a CSS linear() easing, plus its settle duration in ms. */
  function css(preset = 'smooth') {
    const p = params(preset);
    const w = (2 * Math.PI) / p.response;
    const k = w * w;
    const c = 2 * p.damping * w;
    let x = 0;
    let v = 0;
    let t = 0;
    const h = 1 / 600;
    const pts = [];
    while (t < 3) {
      for (let i = 0; i < 10; i++) { const a = k * (1 - x) - c * v; v += a * h; x += v * h; t += h; }
      pts.push(x);
      if (Math.abs(1 - x) < 5e-4 && Math.abs(v) < 5e-3) break;
    }
    const step = Math.max(1, Math.floor(pts.length / 40));
    const out = [0];
    for (let i = step; i < pts.length - 1; i += step) out.push(+pts[i].toFixed(4));
    out.push(1);
    return { easing: `linear(${out.join(', ')})`, ms: Math.round(t * 1000) };
  }

  window.Motion = {
    presets: PRESETS,
    get reduced() { return reduced(); },
    value: (x, opts) => new Spring(x, opts),
    Spring, animate, flip, tracker, rubber, count, css,
  };
})();
