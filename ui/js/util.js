/* Small shared helpers: DOM lookup, escaping, and the number/size/time formatting used across the UI. */
'use strict';
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const plural = (n, w, ws) => `${n} ${n === 1 ? w : ws || w + 's'}`;

  /** Sizes in decimal units (1 MB = 1,000,000 bytes), split so the unit can be set smaller. Decimal on purpose:
      size targets are decimal (Discord's "10 MB"), so a 25 MB target reads "24.6 MB", not "23.5 MB". */
  function bytesParts(b) {
    if (b == null || !isFinite(b)) return { value: '', unit: '' };
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = Math.max(0, b);
    while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
    // 3 significant digits: 4.81 MB, 24.6 MB, 312 MB. Roll over at 999.5 so rounding never shows "1000 KB".
    if (i < u.length - 1 && n >= 999.5) { n /= 1000; i++; }
    const value = i === 0 ? String(Math.round(n)) : n < 9.995 ? n.toFixed(2) : n < 99.95 ? n.toFixed(1) : String(Math.round(n));
    return { value, unit: u[i] };
  }
  const bytes = (b) => { const p = bytesParts(b); return p.value ? `${p.value} ${p.unit}` : ''; };

  /** Media length: "0:42", "4:12", "1:02:10"; under 10 s with a decimal: "4.0 s". */
  function dur(s) {
    if (s == null || isNaN(s)) return '';
    s = Math.max(0, s);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    if (!h && !m && s < 10) return `${s.toFixed(1)} s`;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
  }
  /** Editable timecode with tenths: "1:12.4", "1:02:03.5". */
  function clock(s) {
    s = Math.max(0, s || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const ss = sec.toFixed(1).padStart(4, '0');
    return h ? `${h}:${pad(m)}:${ss}` : `${m}:${ss}`;
  }
  /** Parses "72.5", "1:12.5", "0:01:12.5". Null when it isn't a time. */
  function parseClock(str) {
    const parts = String(str).trim().replace(',', '.').split(':').map(Number);
    if (!parts.length || parts.some((p) => isNaN(p) || p < 0)) return null;
    return parts.reduce((acc, p) => acc * 60 + p, 0);
  }
  /** Time left as a clock: "0:23 left", "1:34 left", "1:02:10 left". */
  function left(s) {
    if (s == null || !isFinite(s)) return '';
    s = Math.max(0, Math.ceil(s));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return (h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`) + ' left';
  }

  function debounce(fn, ms) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  }

  /** Delegated listener: on(root, 'click', '[data-act]', (e, el) => …). */
  function on(root, type, sel, fn, opts) {
    root.addEventListener(type, (e) => {
      const el = e.target.closest(sel);
      if (el && root.contains(el)) fn(e, el);
    }, opts);
  }

  /** Builds an element from an HTML string (one root). */
  function el(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  /** A CSS custom property's computed value on <html>, e.g. cssVar('--bed') → "#1e1d1b"-ish. */
  function cssVar(name, root = document.documentElement) {
    return getComputedStyle(root).getPropertyValue(name).trim();
  }
  /** Any CSS color resolved to #rrggbb (resolves light-dark(), color-mix(), names). */
  function hexColor(css) {
    const c = document.createElement('canvas').getContext('2d');
    const probe = document.createElement('i');
    probe.style.color = css;
    probe.style.display = 'none';
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    c.fillStyle = rgb;
    const f = c.fillStyle;
    if (f.startsWith('#')) return f;
    const m = f.match(/\d+(\.\d+)?/g) || [0, 0, 0];
    return '#' + m.slice(0, 3).map((n) => pad(Math.round(+n).toString(16))).join('');
  }

  window.U = { $, $$, esc, plural, bytes, bytesParts, dur, clock, parseClock, left, debounce, on, el, cssVar, hexColor };
})();
