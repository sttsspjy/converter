/* The settings plate: tabs for the tasks in the queue and every control for video, GIF, audio and image.

   Each tab's pane is built once from a list of fields and then kept in step with the settings by `sync`, so caps
   slide, switches travel and scroll positions survive changes. A field is { html, sync(el), when?() }. Controls
   save through Panel.set(section, key, value) → api.save_settings({section: {key: value}}). */
'use strict';
(() => {
  const M = Model;
  const S = M.S;
  const esc = U.esc;
  const cur = (sec, key) => S.settings[sec][key];
  const enc = (v) => esc(JSON.stringify(v));

  // ── copy ──────────────────────────────────────────────────────────────────
  const QUALITY_HINT = [
    'Indistinguishable from the source. Big files.',
    'Hard to tell apart from the source.',
    'Looks the same at normal viewing. The sweet spot.',
    'Some softening in fine detail and dark scenes.',
    'Visible artifacts. Only when size matters most.',
  ];
  const CODEC_HINT = {
    hevc: 'Half the size of H.264. Plays almost everywhere.',
    h264: 'Plays everywhere, including old devices and every browser.',
    av1: 'Smallest files. Plays in browsers, Discord and recent devices.',
  };
  const VIDEO_AUDIO_HINT = { auto: 'Copies the original audio untouched when it fits, otherwise AAC.', none: 'The output will be silent.' };
  const GIF_FORMAT_HINT = {
    gif: 'Stays a GIF, so it works anywhere a GIF does.',
    webp: 'Animated WebP: usually 3–5× smaller. Works in browsers, Discord and Telegram.',
    mp4: 'A looping silent video, often 10× smaller. For places that don’t need a real GIF.',
  };
  const OPUS_HINT = { 64: 'Speech and podcasts.', 96: 'Fine for casual listening.', 128: 'Transparent for most music. Recommended.', 160: 'Transparent for nearly everyone.', 192: 'Headroom for critical listening.', 256: 'Archival headroom.' };
  const COVER_HINT = {
    keep: 'Embedded exactly as it is. Tags always carry over.',
    shrink: 'Re-saved as an 800 px JPEG. Full-size scans can add several MB per track.',
    remove: 'No embedded art. Tags still carry over.',
  };
  const IMAGE_HINT = { webp: 'Small and supported everywhere modern.', avif: 'Smallest, a little slower to encode.', jpg: 'Maximum compatibility. Transparency becomes white.', png: 'Lossless.' };

  // ── field builders ────────────────────────────────────────────────────────
  const label = (text, val = '') => `<div class="label"><span>${esc(text)}</span><span class="val" data-val>${esc(val)}</span></div>`;
  const hintEl = '<div class="hint" data-hint></div>';
  const setText = (el, sel, text) => { const n = el.querySelector(sel); if (n && n.textContent !== (text || '')) n.textContent = text || ''; };
  const fmtNum = (v) => String(Math.round(v * 100) / 100);

  function grooveHTML(sec, key, opts, cls = '') {
    return `<div class="groove ${cls}" role="group"><span class="cap"></span>${opts.map(([v, text, sub]) =>
      `<button data-set="${sec}.${key}" data-v="${enc(v)}" aria-pressed="false">${sub ? `<span>${esc(text)}</span><small>${esc(sub)}</small>` : esc(text)}</button>`).join('')}</div>`;
  }

  /** A choice in a groove. o: { val(v), hint(v), when(), current(), disabled(v), stack } */
  function choice(sec, key, title, opts, o = {}) {
    return {
      when: o.when,
      html: `<div class="field">${label(title)}${grooveHTML(sec, key, opts, o.stack ? 'stack' : '')}${hintEl}</div>`,
      sync(el) {
        const v = o.current ? o.current() : cur(sec, key);
        Controls.syncGroove(el.querySelector('.groove'), v, o.disabled);
        setText(el, '[data-val]', o.val?.(v));
        setText(el, '[data-hint]', o.hint?.(v));
      },
    };
  }

  /** A slider with detents. o: { min, max, step, ends: [a, b], val(v), hint(v), when() } */
  function slider(sec, key, title, o) {
    const n = Math.round((o.max - o.min) / o.step);
    const ticks = n <= 10 ? Array.from({ length: n + 1 }, (_, i) => `<i class="tick" style="left:${(i / n) * 100}%"></i>`).join('') : '';
    const opts = { ...o, commit: (v) => { if (cur(sec, key) !== v) set(sec, key, v); } };
    return {
      when: o.when,
      html: `<div class="field">${label(title)}<div class="slider" role="slider" tabindex="0" aria-label="${esc(title)}" aria-valuemin="${o.min}" aria-valuemax="${o.max}"
        style="--v:0"><div class="track"><div class="fill"></div>${ticks}<span class="knob"></span></div>
        ${o.ends ? `<div class="ends"><span>${esc(o.ends[0])}</span><span>${esc(o.ends[1])}</span></div>` : ''}</div>${hintEl}</div>`,
      sync(el) {
        const s = el.querySelector('.slider');
        const first = !s._o;
        s._o = opts;
        if (!s.dragging) Controls.showSlider(s, cur(sec, key), !first);
      },
    };
  }

  /** A switch with its label and hint. */
  function toggle(sec, key, title, hint, o = {}) {
    return {
      when: o.when,
      html: `<div class="toggle"><span class="tl">${esc(title)}</span><button class="switch" role="switch" aria-checked="false" aria-label="${esc(title)}" data-switch="${sec}.${key}"><i></i></button>
        <span class="hint">${esc(hint)}</span></div>`,
      sync(el) { Controls.syncSwitch(el.querySelector('.switch'), !!cur(sec, key)); },
    };
  }

  const wellHTML = (sec, key, aria, unit) => `<span class="well"><input inputmode="decimal" spellcheck="false" aria-label="${esc(aria)}" data-well="${sec}.${key}"><span class="unit">${esc(unit)}</span></span>`;
  function syncWell(el, sec, key) {
    const input = el.querySelector('input');
    if (document.activeElement !== input) input.value = fmtNum(cur(sec, key));
  }

  /** A number well on its own line. */
  function well(sec, key, aria, unit, o = {}) {
    return {
      when: o.when,
      html: `<div class="field"><div class="inline">${wellHTML(sec, key, aria, unit)}</div></div>`,
      sync(el) { syncWell(el, sec, key); },
    };
  }

  /** Video target size: presets in a groove, plus a well for any size. */
  function targetSize() {
    return {
      when: () => cur('video', 'mode') === 'size',
      html: `<div class="field">${label('Target size', 'MB')}${grooveHTML('video', 'target_mb', [10, 25, 50, 100, 500].map((p) => [p, String(p)]))}
        <div class="inline">${wellHTML('video', 'target_mb', 'Target size in MB', 'MB')}<span>or type any size</span></div>
        <div class="hint">Discord allows 10 MB, or 500 MB with Nitro.</div></div>`,
      sync(el) {
        Controls.syncGroove(el.querySelector('.groove'), cur('video', 'target_mb'));
        syncWell(el, 'video', 'target_mb');
      },
    };
  }

  /** Missing-tool callout: what's off, why, and a key that downloads the tool, with its progress inline. */
  function callout(tool, bold, why, when) {
    return {
      when,
      html: `<div class="callout">${Icons.update}<div><b>${esc(bold)}</b> ${esc(why)}<div class="callout-act"></div><div class="fail" hidden></div></div></div>`,
      sync(el) {
        const f = S.fetch;
        const act = el.querySelector('.callout-act');
        const failed = !f.active && !!f.error && f.failed === tool;
        let html;
        if (f.active === tool) {
          const p = f.total ? Math.min(1, f.done / f.total) : 0;
          html = `<span class="fetch"><span class="fetch-slab" style="--p:${p.toFixed(3)}"></span></span><span class="tnum">Downloading ${tool}, ${Math.floor(p * 100)}\u00A0%</span>`;
        } else {
          const size = S.sources[tool] ? ` (${U.bytes(S.sources[tool].size)})` : '';
          html = `<button class="key" data-fetch="${tool}" ${f.active ? 'disabled' : ''}>${failed ? 'Try again' : `Download ${tool}${size}`}</button>`;
        }
        if (act._html !== html) { act._html = html; act.innerHTML = html; }
        const fail = el.querySelector('.fail');
        fail.hidden = !failed;
        setText(el, '.fail', failed ? f.error : '');
      },
    };
  }

  /** Audio: "About 12.7 MB for 3 tracks, down from 92.3 MB." */
  function estimate() {
    return {
      html: '<div class="estimate" hidden></div>',
      sync(el) {
        const js = M.jobs().filter((j) => j.task === 'audio' && j.status === 'ready');
        const ests = js.map((j) => M.estimate(j));
        const html = js.length && ests.every(Boolean)
          ? `About <b>${U.bytes(ests.reduce((a, b) => a + b, 0))}</b> for ${U.plural(js.length, 'track')}, down from ${U.bytes(js.reduce((a, j) => a + (M.size(j) || 0), 0))}.`
          : '';
        if (el._html !== html) { el._html = html; el.innerHTML = html; el.hidden = !html; }
      },
    };
  }

  /** "More options": a row that opens a drawer of fields on a height spring. */
  function more(task, what, fields) {
    return {
      fields,
      html: `<div class="more-wrap"><button class="more" data-more="${task}" aria-expanded="false">${Icons.chevR}More options<span class="what">${esc(what)}</span></button>
        <div class="more-body" hidden><div class="inner"></div></div></div>`,
      sync() {},
    };
  }

  // ── the four panes ────────────────────────────────────────────────────────
  const gpuOk = () => !!S.caps.nvenc?.[cur('video', 'codec')];
  const PANES = {
    video: () => [
      choice('video', 'mode', 'Goal', [['quality', 'Keep the look', 'Smallest file at a quality you pick'], ['size', 'Fit a file size', 'Lands just under a limit, like Discord’s']], { stack: true }),
      slider('video', 'quality', 'Quality', { min: 0, max: 4, step: 1, ends: ['Best', 'Smallest'], val: (v) => S.qnames[v], hint: (v) => QUALITY_HINT[v], when: () => cur('video', 'mode') === 'quality' }),
      targetSize(),
      toggle('video', 'auto_scale', 'Lower the resolution when needed', 'Keeps it sharp instead of blocky when the size budget is tight.', { when: () => cur('video', 'mode') === 'size' }),
      choice('video', 'codec', 'Codec', [['hevc', 'HEVC'], ['h264', 'H.264'], ['av1', 'AV1']], { hint: (v) => CODEC_HINT[v] }),
      choice('video', 'resolution', 'Max resolution', [[0, 'Original'], [2160, '4K'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p']],
        { hint: (v) => (v ? 'Never upscales. Portrait videos count their short side.' : '') }),
      choice('video', 'encoder', 'Encoder', [['gpu', 'GPU'], ['cpu', 'CPU']], {
        current: () => (gpuOk() ? cur('video', 'encoder') : 'cpu'),
        disabled: (v) => v === 'gpu' && !gpuOk(),
        val: (v) => (v === 'gpu' ? M.gpuName() : ''),
        hint: (v) => (!gpuOk() ? 'No NVIDIA encoder for this codec here, so the CPU does it.'
          : v === 'gpu' ? 'Many times faster. Files come out a little larger.' : 'Much slower, but about 10–20 % smaller at the same quality.'),
      }),
      more('video', 'Speed, frame rate, audio, container', [
        choice('video', 'speed', 'Encoder speed', [['fast', 'Faster'], ['balanced', 'Balanced'], ['small', 'Smaller file']]),
        choice('video', 'fps', 'Frame rate', [[0, 'Original'], [60, '60'], [30, '30'], [24, '24']], { hint: (v) => (v ? 'Only lowers it, never raises.' : '') }),
        choice('video', 'audio', 'Audio', [['auto', 'Auto'], ['aac', 'AAC'], ['opus', 'Opus'], ['none', 'Remove']], { hint: (v) => VIDEO_AUDIO_HINT[v] || '' }),
        choice('video', 'audio_kbps', 'Audio bitrate', [[64, '64'], [96, '96'], [128, '128'], [160, '160'], [192, '192']], {
          val: () => 'kbps',
          when: () => ['aac', 'opus'].includes(cur('video', 'audio')) || (cur('video', 'audio') === 'auto' && cur('video', 'mode') === 'size'),
          hint: () => (cur('video', 'mode') === 'size' ? 'Lowered automatically when the size budget is tight.' : ''),
        }),
        choice('video', 'container', 'Container', [['mp4', 'MP4'], ['mkv', 'MKV']], {
          hint: (v) => (v === 'mkv' ? 'Keeps subtitles and every audio track.' : 'Plays anywhere. Subtitles are dropped.'),
        }),
      ]),
    ],
    gif: () => [
      choice('gif', 'format', 'Output', [['gif', 'GIF'], ['webp', 'WebP'], ['mp4', 'MP4']], { hint: (v) => GIF_FORMAT_HINT[v] }),
      choice('gif', 'max_side', 'Longest side', [[0, 'Original'], [800, '800'], [640, '640'], [480, '480'], [320, '320']], { val: () => 'pixels', hint: () => 'Halving the size cuts the file to about a quarter.' }),
      choice('gif', 'fps', 'Frame rate', [[0, 'Original'], [30, '30'], [20, '20'], [15, '15'], [10, '10']]),
      choice('gif', 'colors', 'Colors', [[256, '256'], [128, '128'], [64, '64'], [32, '32']], { when: () => cur('gif', 'format') === 'gif' }),
      choice('gif', 'dither', 'Dithering', [['sierra2_4a', 'Smooth'], ['bayer', 'Pattern'], ['none', 'None']], {
        when: () => cur('gif', 'format') === 'gif', hint: () => 'Smooth looks best. Pattern and None compress better on flat art.',
      }),
      slider('gif', 'lossy', 'Lossy compression', {
        min: 0, max: 200, step: 10, val: (v) => (v ? String(v) : 'Off'),
        hint: () => 'Higher is smaller and grainier. Up to about 80 is usually invisible.',
        when: () => cur('gif', 'format') === 'gif' && !!S.caps.gifsicle,
      }),
      callout('gifsicle', 'Lossy GIF compression is off.', 'It needs gifsicle, a small tool that usually cuts another 30–60 %.',
        () => cur('gif', 'format') === 'gif' && !S.caps.gifsicle),
      slider('gif', 'quality', 'Quality', { min: 10, max: 100, step: 5, val: (v) => String(v), when: () => cur('gif', 'format') !== 'gif' }),
      toggle('gif', 'limit_on', 'Keep it under a size', 'Shrinks the frame step by step until it fits.'),
      well('gif', 'limit_mb', 'Size limit in MB', 'MB', { when: () => !!cur('gif', 'limit_on') }),
    ],
    audio: () => [
      choice('audio', 'format', 'Format', [['opus', 'Opus', 'Smallest. Transparent at 128 kbps'], ['mp3', 'MP3', 'Plays on anything'], ['aac', 'AAC (.m4a)', 'For Apple devices'], ['flac', 'FLAC', 'Lossless']], { stack: true }),
      callout('opusenc', 'Opus needs opusenc,', 'the official Opus encoder. It carries tags and cover art over intact.',
        () => cur('audio', 'format') === 'opus' && !S.caps.opusenc),
      choice('audio', 'opus_kbps', 'Bitrate', [[64, '64'], [96, '96'], [128, '128'], [160, '160'], [192, '192'], [256, '256']],
        { val: () => 'kbps', hint: (v) => OPUS_HINT[v] || '', when: () => cur('audio', 'format') === 'opus' }),
      choice('audio', 'mp3_kbps', 'Bitrate', [[128, '128'], [192, '192'], [256, '256'], [320, '320']], { val: () => 'kbps', when: () => cur('audio', 'format') === 'mp3' }),
      choice('audio', 'aac_kbps', 'Bitrate', [[128, '128'], [192, '192'], [256, '256'], [320, '320']], { val: () => 'kbps', when: () => cur('audio', 'format') === 'aac' }),
      choice('audio', 'cover', 'Cover art', [['keep', 'Keep'], ['shrink', 'Shrink'], ['remove', 'Remove']], { hint: (v) => COVER_HINT[v] }),
      toggle('output', 'copy_art', 'Copy folder art', 'cover.jpg, folder.jpg and the like go along when you convert a folder.', { when: () => cur('output', 'mode') === 'folder' }),
      estimate(),
    ],
    image: () => [
      choice('image', 'format', 'Format', [['webp', 'WebP'], ['avif', 'AVIF'], ['jpg', 'JPG'], ['png', 'PNG']], { hint: (v) => IMAGE_HINT[v] }),
      slider('image', 'quality', 'Quality', { min: 30, max: 100, step: 1, val: (v) => String(v), when: () => cur('image', 'format') !== 'png' }),
      choice('image', 'max_side', 'Longest side', [[0, 'Original'], [3840, '3840'], [2560, '2560'], [1920, '1920'], [1280, '1280']], { val: () => 'pixels', hint: () => 'Never upscales.' }),
    ],
  };

  // ── building and syncing panes ────────────────────────────────────────────
  const panes = {};               // task → { el, fields: [{spec, el}] }
  const moreOpen = {};            // task → bool, for this session
  let tab = null;
  let userTab = false;            // the user picked a tab; from then on only they change it
  let hadWork = false;            // files were waiting at the last sync
  let tabsEl, panesEl;
  let smoothEasing = null;        // the smooth spring as a CSS linear() curve, for the pane switch

  function build(task) {
    const el = U.el(`<div class="pane" role="tabpanel" aria-label="${M.TAB_NAME[task]} settings" hidden></div>`);
    const fields = [];
    const add = (spec, parent) => {
      const f = U.el(spec.html);
      parent.appendChild(f);
      fields.push({ spec, el: f });
      if (spec.fields) {
        const inner = f.querySelector('.inner');
        spec.fields.forEach((s) => add(s, inner));
      }
    };
    PANES[task]().forEach((s) => add(s, el));
    panesEl.appendChild(el);
    panes[task] = { el, fields };
    return panes[task];
  }

  function syncPane(task) {
    const p = panes[task];
    if (!p) return;
    for (const { spec, el } of p.fields) {
      const on = spec.when ? !!spec.when() : true;
      if (el.hidden === on) el.hidden = !on;
      if (on && !p.el.hidden && !el.closest('.more-body[hidden]')) spec.sync(el);   // a closed drawer syncs when opened
    }
  }

  /** Files not finished yet, per task: the counts on the tabs. */
  function tabCounts() {
    const counts = {};
    for (const j of M.jobs()) if (j.task && j.status !== 'unsupported' && j.status !== 'done') counts[j.task] = (counts[j.task] || 0) + 1;
    return counts;
  }

  /** All four tabs, always (image settings can be set while only a video is listed), with a count where files are
      waiting. The plate opens on the first task with files, and follows the first files into an idle list until the
      user picks a tab; it never switches by itself while files are waiting. */
  function syncTabs() {
    const counts = tabCounts();
    if (!tabsEl.firstChild) {
      tabsEl.innerHTML = `<div class="groove tabs-g" role="tablist"><span class="cap"></span>${M.TASKS.map((t) =>
        `<button role="tab" data-tab="${t}" data-v="${enc(t)}" aria-pressed="false" aria-selected="false">${M.TAB_NAME[t]}<span class="n"></span></button>`).join('')}</div>`;
    }
    for (const b of tabsEl.querySelectorAll('[data-tab]')) {
      const n = counts[b.dataset.tab] || '';
      const nEl = b.querySelector('.n');
      if (nEl.textContent !== String(n)) nEl.textContent = n;
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    }
    const work = Object.keys(counts).length > 0;
    const first = M.TASKS.find((t) => counts[t]) || 'video';
    if (!tab) show(first, false);
    else if (work && !hadWork && !userTab && !counts[tab]) show(first);
    else Controls.syncGroove(tabsEl.querySelector('.groove'), tab);
    hadWork = work;
  }

  /** Switch tabs: the cap slides; the outgoing pane fades out in 70 ms, then the new one comes in over 180 ms,
      shifted 8 px in the direction of travel, so the two are never readable at once. */
  function show(task, animate = true) {
    if (task === tab) return;
    const from = tab;
    tab = task;
    const dir = Math.sign(M.TASKS.indexOf(task) - M.TASKS.indexOf(from)) || 1;
    const next = panes[task] || build(task);
    const prev = from && panes[from];
    next.el.hidden = false;
    next.el.inert = false;
    syncPane(task);
    Controls.placeCaps(next.el);
    Controls.syncGroove(tabsEl.querySelector('.groove'), task);
    tabsEl.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === task)));
    for (const p of Object.values(panes)) { p.anim?.cancel(); p.anim = null; }
    for (const [t, p] of Object.entries(panes)) if (t !== task && t !== from) p.el.hidden = true;
    if (!prev || !animate || Motion.reduced) {
      if (prev) prev.el.hidden = true;
      return;
    }
    prev.el.inert = true;
    prev.anim = prev.el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 70, easing: 'ease-out', fill: 'forwards' });
    prev.anim.onfinish = () => { if (tab !== from) { prev.anim?.cancel(); prev.anim = null; prev.el.hidden = true; prev.el.inert = false; } };
    next.anim = next.el.animate([{ opacity: 0, transform: `translateX(${8 * dir}px)` }, { opacity: 1, transform: 'none' }],
      { duration: 180, delay: 60, easing: (smoothEasing ??= Motion.css('smooth').easing), fill: 'backwards' });
    next.anim.onfinish = () => { next.anim = null; };
  }

  /** A typed number: "2,5" is 2.5, but "1,000" (groups of three after a comma, no other separator) is a thousand. */
  function parseNum(text) {
    const t = String(text).trim().replace(/\s+/g, '');
    if (!t) return NaN;
    return Number(/^\d{1,3}(,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.'));
  }

  /** Invalid input springs back to the last good value with a short shake. */
  function commitWell(input) {
    const [sec, key] = input.dataset.well.split('.');
    const rounded = Math.round(parseNum(input.value) * 100) / 100;
    if (!(rounded > 0) || rounded > 100000) {
      input.value = fmtNum(cur(sec, key));
      Controls.shake(input.closest('.well'));
      return;
    }
    input.value = fmtNum(rounded);
    if (rounded !== cur(sec, key)) set(sec, key, rounded);
  }

  // ── More options drawer ───────────────────────────────────────────────────
  function openMore(wrap, open) {
    const btn = wrap.querySelector('.more');
    const body = wrap.querySelector('.more-body');
    const task = btn.dataset.more;
    moreOpen[task] = open;
    btn.setAttribute('aria-expanded', String(open));
    const chev = btn.querySelector('.i');
    if (!btn._r) btn._r = Motion.value(open ? 90 : 0).on((d) => { chev.style.transform = d ? `rotate(${d}deg)` : ''; });
    if (open) { body.hidden = false; syncPane(task); Controls.placeCaps(body); }
    const h = body.firstChild.offsetHeight;
    if (!body._h) body._h = Motion.value(open ? 0 : h).on((x) => { body.style.height = `${x}px`; });
    if (Motion.reduced) {
      btn._r.set(open ? 90 : 0);
      body._h.set(open ? h : 0);
      body.style.height = open ? '' : '0px';
      body.hidden = !open;
      return;
    }
    btn._r.to(open ? 90 : 0, 'snappy');
    body._h.follow(body.offsetHeight).to(open ? h : 0, 'smooth');
    body._h.done().then(() => {
      if (moreOpen[task] !== open) return;
      if (open) body.style.height = '';
      else body.hidden = true;
    });
  }

  // ── saving ────────────────────────────────────────────────────────────────
  /** Change one setting: shown at once, saved through the backend, then everything that depends on it re-derives. */
  async function set(sec, key, value) {
    S.settings[sec][key] = value;
    sync();
    if (sec === 'output') Bar.update();
    const saved = await M.call('save_settings', { [sec]: { [key]: value } });
    if (saved) S.settings = saved;
    sync();
    App.settingsChanged();
  }

  function onClick(e) {
    const t = e.target;
    const tabKey = t.closest('[data-tab]');
    if (tabKey) { userTab = true; show(tabKey.dataset.tab); return; }
    const b = t.closest('button[data-set]');
    if (b && !b.disabled) {
      const [sec, key] = b.dataset.set.split('.');
      const v = JSON.parse(b.dataset.v);
      if (v !== cur(sec, key)) set(sec, key, v);
      return;
    }
    const sw = t.closest('[data-switch]');
    if (sw) { const [sec, key] = sw.dataset.switch.split('.'); set(sec, key, !cur(sec, key)); return; }
    const m = t.closest('[data-more]');
    if (m) { openMore(m.closest('.more-wrap'), m.getAttribute('aria-expanded') !== 'true'); return; }
    const f = t.closest('[data-fetch]');
    if (f) App.fetchTools([f.dataset.fetch]);
  }

  // ── public ────────────────────────────────────────────────────────────────
  function sync() {
    if (!tabsEl) return;
    syncTabs();
    syncPane(tab);
  }

  function init() {
    tabsEl = U.$('#tabs');
    panesEl = U.$('#panes');
    const panel = U.$('#panel');
    panel.addEventListener('click', onClick);
    panel.addEventListener('change', (e) => { if (e.target.dataset.well) commitWell(e.target); });
    panel.addEventListener('keydown', (e) => {
      if (e.target.dataset?.well && e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
      Controls.grooveKeys(e);
    });
    Controls.bindSliders(panel);
    sync();
    const replace = () => { Controls.placeCaps(tabsEl); if (tab) Controls.placeCaps(panes[tab].el); };
    document.fonts?.ready.then(replace);
    addEventListener('resize', U.debounce(replace, 60));
  }

  window.Panel = {
    init, sync, set,
    setTab: (t) => { if (M.TASKS.includes(t)) { userTab = true; show(t); } },
    get tab() { return tab; },
  };
})();
