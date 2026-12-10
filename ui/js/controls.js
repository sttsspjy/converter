/* Controls shared by the settings plate and the bottom bar: the groove (keys in a channel with one sliding cap), the
   switch, the slider with detents, and the shake a number well gives when it rejects a value. All motion runs on
   Motion springs, so a cap or knob retargets mid-flight without a jump. */
'use strict';
(() => {
  // ── groove ────────────────────────────────────────────────────────────────
  /** Marks the key whose data-v equals `value` as pressed, optionally disables some, and slides the cap to it.
      The cap is measured only when the value changed or it hasn't been placed yet, so syncing on a poll reads no
      layout; resizes and font loads re-place caps through placeCaps. */
  function syncGroove(g, value, disabled) {
    for (const b of g.querySelectorAll(':scope > button')) {
      const v = JSON.parse(b.dataset.v);
      const on = v === value;
      if (b.getAttribute('aria-pressed') !== String(on)) b.setAttribute('aria-pressed', String(on));
      const off = !!disabled?.(v);
      if (b.disabled !== off) b.disabled = off;
    }
    const cap = g.querySelector(':scope > .cap');
    if (g._v !== value || cap?.style.visibility !== 'visible') placeCap(g, true);
    g._v = value;
  }

  /** The cap measures the pressed key, so keys can size to their content. Jumps the first time it's shown. */
  function placeCap(g, animate) {
    const cap = g.querySelector(':scope > .cap');
    if (!cap) return;
    const on = g.querySelector(':scope > button[aria-pressed="true"]');
    if (!on) { cap.style.visibility = 'hidden'; return; }
    if (!g.offsetParent) return;                       // not laid out (a hidden pane); placed when shown
    const stack = g.classList.contains('stack');
    const pos = stack ? on.offsetTop : on.offsetLeft;
    const len = stack ? on.offsetHeight : on.offsetWidth;
    let c = cap._c;
    if (!c) {
      c = cap._c = { p: Motion.value(pos), l: Motion.value(len) };
      const apply = () => {
        cap.style.transform = stack ? `translateY(${c.p.x}px)` : `translateX(${c.p.x}px)`;
        cap.style[stack ? 'height' : 'width'] = `${c.l.x}px`;
      };
      c.p.on(apply);
      c.l.on(apply);
    }
    const jump = !animate || cap.style.visibility !== 'visible';
    cap.style.visibility = 'visible';
    if (jump) { c.p.set(pos); c.l.set(len); } else { c.p.to(pos, 'snappy'); c.l.to(len, 'snappy'); }
  }
  const placeCaps = (root, animate = false) => root.querySelectorAll('.groove').forEach((g) => placeCap(g, animate));

  /** Arrow keys move between a groove's keys and press them, like radio buttons. */
  function grooveKeys(e) {
    const b = e.target.closest?.('.groove > button');
    if (!b || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const keys = [...b.parentElement.querySelectorAll(':scope > button:not(:disabled)')];
    const i = keys.indexOf(b) + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1);
    const next = keys[(i + keys.length) % keys.length];
    e.preventDefault();
    next.focus();
    next.click();
  }

  // ── switch ────────────────────────────────────────────────────────────────
  function syncSwitch(sw, on) {
    if (sw._x && sw.getAttribute('aria-checked') === String(on)) return;
    sw.setAttribute('aria-checked', String(on));
    const cap = sw.firstElementChild;
    if (!sw._x) sw._x = Motion.value(on ? 16 : 0).on((x) => { cap.style.transform = x ? `translateX(${x}px)` : ''; });
    else sw._x.to(on ? 16 : 0, 'snappy');
  }

  // ── slider ────────────────────────────────────────────────────────────────
  // A slider element carries its options in el._o = { min, max, step, val(v), hint(v), commit(v) }.
  const frac = (o, v) => (v - o.min) / (o.max - o.min);
  const snap = (o, v) => Math.max(o.min, Math.min(o.max, Math.round((v - o.min) / o.step) * o.step + o.min));

  /** Show `v`: knob position, aria, the live value beside the field's label and the hint below it. */
  function showSlider(s, v, animate) {
    const o = s._o;
    const f = frac(o, v);
    if (!s._k) s._k = Motion.value(f).on((x) => s.style.setProperty('--v', x.toFixed(4)));
    else if (animate) s._k.to(f, 'snappy');
    else s._k.set(f);
    s._v = v;
    const text = o.val ? o.val(v) : String(v);
    s.setAttribute('aria-valuenow', v);
    s.setAttribute('aria-valuetext', text);
    const field = s.closest('.field');
    setText(field.querySelector('[data-val]'), text);
    setText(field.querySelector('[data-hint]'), o.hint?.(v));
  }
  const setText = (el, t) => { if (el && el.textContent !== (t || '')) el.textContent = t || ''; };

  /** Pointer and keyboard for every slider under `root`. Live values while moving; commit on release. */
  function bindSliders(root) {
    root.addEventListener('pointerdown', (e) => {
      const s = e.target.closest('.slider');
      if (!s || e.button !== 0) return;
      e.preventDefault();
      s.focus();
      s.setPointerCapture(e.pointerId);
      const o = s._o;
      const detents = (o.max - o.min) / o.step <= 10;
      const track = s.querySelector('.track');
      const move = (ev) => {
        const r = track.getBoundingClientRect();
        const f = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
        const v = snap(o, o.min + f * (o.max - o.min));
        if (detents) showSlider(s, v, true);           // a few stops: the knob springs from detent to detent
        else { showSlider(s, v, false); s._k.set(f); }  // many: it follows the pointer 1:1
      };
      const up = () => {
        s.dragging = false;
        s.removeEventListener('pointermove', move);
        s.removeEventListener('pointerup', up);
        s.removeEventListener('pointercancel', up);
        showSlider(s, s._v, true);
        o.commit(s._v);
      };
      s.dragging = true;
      move(e);
      s.addEventListener('pointermove', move);
      s.addEventListener('pointerup', up);
      s.addEventListener('pointercancel', up);
    });
    root.addEventListener('keydown', (e) => {
      const s = e.target.closest?.('.slider');
      if (!s) return;
      const o = s._o;
      const page = Math.max(o.step, Math.round((o.max - o.min) / 10 / o.step) * o.step);
      const delta = { ArrowRight: o.step, ArrowUp: o.step, ArrowLeft: -o.step, ArrowDown: -o.step, PageUp: page, PageDown: -page }[e.key];
      let v;
      if (delta) v = snap(o, s._v + delta);
      else if (e.key === 'Home') v = o.min;
      else if (e.key === 'End') v = o.max;
      else return;
      e.preventDefault();
      e.stopPropagation();
      showSlider(s, v, true);
      clearTimeout(s._t);
      s._t = setTimeout(() => o.commit(s._v), 250);
    });
  }

  // ── a rejected value: two quick cycles of a 6 px shake ────────────────────
  function shake(el) {
    Motion.animate(0, 0, {
      response: 0.16, damping: 0.28, v: 235, essential: true,
      onUpdate: (x) => { el.style.transform = Math.abs(x) > 0.05 ? `translateX(${x}px)` : ''; },
    });
  }

  window.Controls = { syncGroove, placeCap, placeCaps, grooveKeys, syncSwitch, showSlider, bindSliders, shake };
})();
