/* One row of the queue: a file lying on the bed as a slab whose length is its size.

   The slab is driven by three springs written to CSS custom properties on the lane: --orig (the footprint, a
   fraction of the lane), --done (how far the press has travelled) and --ratio (output ÷ original). The CSS clips the
   slab parts from those, so progress only repaints. The readout's numerals loosen and tighten with --done.

   A row patches itself from a job (`patch`), and caches each part's markup so unchanged parts never touch the DOM. */
'use strict';
(() => {
  const M = Model;
  const FLOOR = 0.16;

  /** Footprint: 0.16 + 0.84 × √(size ÷ largest), so a 3 MB screenshot and a 312 MB clip share one ruler. The ratio
      is capped at 1:400 so a tiny file next to a huge one keeps a visible slab. */
  const footprint = (bytes, largest) => (bytes && largest) ? FLOOR + (1 - FLOOR) * Math.sqrt(Math.max(1 / 400, Math.min(1, bytes / largest))) : FLOOR;

  const sizeHTML = (b) => { const p = U.bytesParts(b); return p.value ? `${p.value}<span class="u">${p.unit}</span>` : ''; };
  const pct = (n) => `${n}\u00A0%`;
  const icon = (name, cls) => (cls ? Icons[name].replace('class="i"', `class="i ${cls}"`) : Icons[name]);
  const act = (name, iconName, label) => `<button class="icon" data-act="${name}" title="${label}" aria-label="${label}">${Icons[iconName]}</button>`;
  const smallKey = (name, iconName, label, extra = '') => `<button class="key small" data-act="${name}" ${extra}>${iconName ? Icons[iconName] : ''}${U.esc(label)}</button>`;
  const sentence = (s) => { s = String(s || '').trim(); return s && !/[.!?…]$/.test(s) ? s + '.' : s; };

  function laneMode(j) {
    switch (j.status) {
      case 'probing': return 'weigh';
      case 'ready': case 'queued': return 'raw';
      case 'running': return 'press';
      case 'done': return M.skipped(j) ? 'skip' : (M.ratio(j) ?? 1) > 1 ? 'over' : 'pressed';
      case 'error': return 'failed';
      case 'cancelled': return 'dim';
      default: return 'none';
    }
  }

  // ── markup for the parts that come straight from the job ─────────────────
  function thumbHTML(j) {
    const timed = (j.kind === 'video' || j.kind === 'gif') && j.info?.duration;
    const dur = timed ? `<span class="dur">${U.dur(j.info.duration)}</span>` : '';
    const body = j.thumb ? `<img src="${j.thumb}" alt="" draggable="false">` : (Icons[M.TASK_ICON[j.kind]] || Icons.file);
    return body + dur;
  }

  function taskHTML(j, editable) {
    const label = M.taskLabel(j.kind, j.task);
    if (!label) return '';
    const glyph = Icons[M.TASK_ICON[j.task]] || '';
    if (editable && j.tasks?.length > 1) {
      return `<button class="task" data-act="task" aria-haspopup="menu" aria-expanded="false" title="What to do with this file">${glyph}${label}${icon('chev', 'chev')}</button>`;
    }
    return `<span class="task">${glyph}${label}</span>`;
  }

  function trimmedHTML(j) {
    const t = M.trimText(j);
    return t ? `<span class="trimmed">${Icons.trim}Trimmed to ${t}</span>` : '';
  }

  /** A ready job's plan problem: the cause in red, and the fix as keys beside it. */
  function problemHTML(j, p) {
    const S = M.S;
    let text = sentence(p.problem);
    let keys = '';
    if (p.problem_kind === 'too_long' && p.target_mb) {
      text = `Too long for ${p.target_mb} MB.`;
      if (M.canTrim(j)) keys += smallKey('trim', 'trim', 'Trim it');
      if (p.need_mb) keys += smallKey('allow', null, `Allow ${p.need_mb} MB`, `data-mb="${p.need_mb}"`);
    } else if (p.problem_kind === 'needs_tool' && p.tool) {
      text = `${p.tool === 'opusenc' ? 'Opus' : 'This'} needs ${p.tool}.`;
      const f = S.fetch;
      if (f.active === p.tool) keys = `<span class="t">Downloading ${p.tool}…</span>`;
      else keys = smallKey('fetch', 'update', `Download ${p.tool}${S.sources[p.tool] ? ` (${U.bytes(S.sources[p.tool].size)})` : ''}`, `data-tool="${p.tool}"`);
    } else if (p.problem_kind === 'missing_encoder' && j.task === 'video' && S.caps.nvenc?.[S.settings.video.codec] && S.settings.video.encoder !== 'gpu') {
      keys = smallKey('gpu', null, 'Use the GPU encoder');
    }
    return `<span class="err">${U.esc(text)}</span>${keys}`;
  }

  /** When a queued job will start, from the dispatcher's rules: video and GIF jobs run one at a time ("Starts after
      clutch-ace.gif"); audio and image jobs share max(2, min(8, cores ÷ 2)) slots ("Starts next", "Waiting for
      2 files to finish"). */
  const LIGHT_SLOTS = Math.max(2, Math.min(8, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
  function startsText(j) {
    const heavy = (t) => t === 'video' || t === 'gif';
    if (heavy(j.task)) {
      let before = null;
      for (const o of M.jobs()) {
        if (o.id === j.id) break;
        if (heavy(o.task) && (o.status === 'queued' || o.status === 'running')) before = o;
      }
      return before ? `Starts after ${before.name}` : 'Starts next';
    }
    let waits = 1 - LIGHT_SLOTS;
    let past = false;
    for (const o of M.jobs()) {
      if (o.id === j.id) { past = true; continue; }
      if (heavy(o.task)) continue;
      if (o.status === 'running' || (o.status === 'queued' && !past)) waits++;
    }
    return waits > 0 ? `Waiting for ${U.plural(waits, 'file')} to finish` : 'Starts next';
  }

  function statusHTML(j, expanded) {
    const esc = U.esc;
    const editable = ['ready', 'error', 'cancelled'].includes(j.status);
    const summary = M.summary(j);
    switch (j.status) {
      case 'probing': return '<span class="t">Reading the file…</span>';
      case 'unsupported': return `<span class="t">${esc(sentence(j.error) || 'Not a video, audio or image file.')}</span>`;
      case 'ready': {
        const p = M.problem(j);
        return taskHTML(j, editable) + (p ? problemHTML(j, p) : `<span class="t">${esc(summary)}</span>`) + trimmedHTML(j);
      }
      case 'queued':
        return taskHTML(j, false) + (summary ? `<span class="t">${esc(summary)}</span>` : '') + `<span class="faint">${esc(startsText(j))}</span>` + trimmedHTML(j);
      case 'running': {
        const speed = j.speed ? ` at ${j.speed.toFixed(j.speed < 10 ? 1 : 0)}× speed` : '';
        const retry = M.retryText(j);
        return taskHTML(j, false) + `<span class="ink">${esc(M.stageText(j) + speed)}</span>` +
          (retry ? `<span class="t" title="${esc((j.notes || []).join('\n'))}">${esc(retry)}</span>` : '') +
          (summary ? `<span class="faint">${esc(summary)}</span>` : '');
      }
      case 'done': {
        const warn = j.warning ? `<span class="warn">${esc(sentence(j.warning))}</span>` : '';
        if (M.skipped(j)) return '<span class="t">Skipped. A file with that name is already there.</span>' + warn;
        const d = M.delta(j);
        if (d > 0) return `<span class="warn">Came out ${pct(d)} bigger. The original was already well compressed, so keep that one.</span>` + warn;
        const tries = (j.notes || []).length;
        const faint = summary + (tries ? `, took ${tries + 1} tries` : '');
        return `${smallKey('compare', 'compare', 'Compare')}<span class="saved">Saved as <button class="link" data-act="open" title="${esc(j.out)}">${esc(M.fileName(j.out))}</button></span>` +
          (faint ? `<span class="faint" title="${esc((j.notes || []).join('\n'))}">${esc(faint)}</span>` : '') + warn;
      }
      case 'error': {
        // Plain-words errors (a plan that can't work) have no tool output; for tool failures the hint says it plainly.
        const text = j.log && j.hint?.text ? j.hint.text : (j.error || j.hint?.text || 'Something went wrong.');
        let fix = '';
        if (j.hint?.action === 'retry_cpu') fix = smallKey('cpu', 'cpu', 'Retry on CPU');
        else if (j.hint?.action === 'trim' && M.canTrim(j)) fix = smallKey('trim', 'trim', 'Trim it');
        const log = j.log ? `<button class="link" data-act="log">${expanded ? 'Hide' : 'Show'} ffmpeg output</button>` : '';
        return `<span class="err" title="${esc(j.error || '')}">${esc(sentence(text))}</span>${fix}${log}`;
      }
      case 'cancelled': return taskHTML(j, editable) + '<span class="t">Cancelled</span>' + trimmedHTML(j);
      default: return '';
    }
  }

  function actionsHTML(j) {
    const remove = act('remove', 'x', 'Remove from list');
    const trim = M.canTrim(j) ? act('trim', 'trim', 'Trim') : '';
    switch (j.status) {
      case 'ready': return trim + remove;
      case 'queued': return act('cancel', 'unqueue', 'Don’t convert');
      case 'running': return act('cancel', 'stop', 'Stop');
      case 'done': return j.out ? act('copy', 'copy', 'Copy file (Ctrl+C)') + act('reveal', 'reveal', 'Show in folder') + remove : remove;
      case 'error': case 'cancelled': return trim + act('retry', 'retry', 'Try again') + remove;
      default: return remove;
    }
  }

  /** The readout for every state but running, which is drawn frame by frame from --done. */
  function readoutHTML(j, mode) {
    const s = M.size(j);
    const r = M.ratio(j);
    switch (mode) {
      case 'pressed': return [`<div class="big dense">${sizeHTML(j.out_size)}</div>`, `<div class="sub">${M.delta(j) === 0 ? 'same size' : `from ${U.bytes(s)}`}</div>`];
      case 'over': return [`<div class="big dense">${sizeHTML(j.out_size)}</div>`, `<div class="sub over">+${pct(Math.round((r - 1) * 100))}, from ${U.bytes(s)}</div>`];
      case 'raw': {
        const est = M.estimate(j);
        return [`<div class="big loose">${sizeHTML(s)}</div>`, est ? `<div class="sub">about ${U.bytes(est)}</div>` : ''];
      }
      case 'failed': case 'dim': case 'none': return [`<div class="big loose dim">${sizeHTML(s)}</div>`, ''];
      default: return [`<div class="big loose">${sizeHTML(s)}</div>`, ''];
    }
  }

  // ── the row ──────────────────────────────────────────────────────────────
  class Row {
    constructor(id) {
      this.id = id;
      this.job = null;
      this.mode = null;
      this.cache = {};
      this.inGroup = false;
      this.expanded = false;     // the ffmpeg output is showing
      this.entering = false;     // waiting for its extrusion to start
      this.landing = false;      // finished and waiting for (or running) its payoff, which owns the lane and text
      this.fp = 0;
      this.visible = true;
      this.el = U.el(`<li class="row" role="option" tabindex="-1" aria-selected="false" data-id="${id}">
        <span class="grip" aria-hidden="true">${Icons.grip}</span>
        <div class="thumb"></div>
        <div class="name"><span class="dir"></span><b></b><span class="spec"></span></div>
        <div class="lane" aria-hidden="true"><i class="hollow"></i><i class="raw"></i><i class="cut"></i><i class="score"></i><i class="pressed"></i><i class="over"></i><i class="ram"></i><i class="stop"></i><span class="freed"></span></div>
        <div class="readout"><div class="big"></div><div class="sub"></div></div>
        <div class="actions"></div>
        <div class="status"></div>
      </li>`);
      const q = (s) => this.el.querySelector(s);
      this.$ = { thumb: q('.thumb'), name: q('.name b'), dir: q('.name .dir'), spec: q('.spec'), lane: q('.lane'), freed: q('.freed'), readout: q('.readout'), actions: q('.actions'), status: q('.status') };
      const lane = this.$.lane;
      this.orig = Motion.value(0).on((v) => lane.style.setProperty('--orig', v.toFixed(4)));
      this.ratio = Motion.value(1).on((v) => lane.style.setProperty('--ratio', Math.max(0.001, v).toFixed(4)));
      this.done = Motion.value(0).on((v) => { lane.style.setProperty('--done', v.toFixed(4)); if (this.live) this.drawLive(v); });
      this.live = false;          // the readout follows --done (running, and the payoff's last stroke)
      this.glide = null;          // dead reckoning between polls while running: {p, t, rate}
    }

    /** Write a part only when its markup changed. */
    put(key, el, html) {
      if (this.cache[key] === html) return false;
      this.cache[key] = html;
      el.innerHTML = html;
      return true;
    }

    /** Bring the row up to date with `j`. `fp` is its footprint; `first` means no animation (boot, or just created). */
    patch(j, fp, { first = false, payoff } = {}) {
      const prev = this.job;
      const wasRunning = prev?.status === 'running';
      this.job = j;
      const el = this.el;
      const mode = laneMode(j);

      if (!prev || prev.status !== j.status) {
        if (prev) el.classList.remove(`is-${prev.status}`);
        el.classList.add(`is-${j.status}`);
      }
      el.classList.toggle('movable', M.canMove(j));
      el.classList.toggle('has-warn', j.status === 'done' && (!!j.warning || (M.delta(j) ?? 0) > 0));
      el.classList.toggle('has-problem', !!M.problem(j));

      // thumbnail, name, specs
      const th = this.$.thumb;
      if (this.put('thumb', th, thumbHTML(j))) {
        th.className = `thumb${j.kind === 'audio' && j.thumb ? ' square' : ''}${j.thumb ? '' : ' glyph'}`;
      }
      // The folder (when the row isn't under a group line) gives way before the file name does.
      this.put('dir', this.$.dir, !this.inGroup && j.rel_dir ? `${U.esc(M.relDir(j))}/` : '');
      if (this.put('name', this.$.name, U.esc(j.name))) this.$.name.parentNode.title = j.path || j.name;
      this.put('spec', this.$.spec, M.specParts(j).map(U.esc).join('&ensp;'));

      // the slab
      this.setFootprint(fp, first);
      if (this.landing) return;
      const lane = this.$.lane;
      const est = M.estimate(j);
      const s = M.size(j);
      lane.classList.toggle('has-est', !!(est && s && mode === 'raw' && est < s));
      if (est && s) lane.style.setProperty('--est', Math.min(1, est / s).toFixed(4));

      if (mode === 'press') this.press(j, first || !wasRunning);
      else if (wasRunning && (mode === 'pressed' || mode === 'over') && !first) {
        // The queue runs payoffs one at a time; until this one starts, the row keeps showing its last frame.
        this.glide = null;
        this.landing = true;
        payoff(this);
        return;
      } else this.rest(j, mode, first);

      this.setMode(lane, mode);
      this.patchText(j, mode);
    }

    setMode(lane, mode) {
      if (this.mode === mode) return;
      if (this.mode) lane.classList.remove(`m-${this.mode}`);
      lane.classList.add(`m-${mode}`);
      this.mode = mode;
    }

    setFootprint(fp, jump) {
      if (Math.abs(this.fp - fp) < 1e-4) return;
      this.fp = fp;
      if (this.entering) return;
      if (jump) this.orig.set(fp);
      else this.orig.to(fp, 'smooth');
    }

    /** Running: the ratio follows the bytes written so far; --done is driven by the queue's glide loop. */
    press(j, starting) {
      const s = M.size(j);
      const est = M.estimate(j);
      // Bytes written so far say how hard it's pressing; without them (an analysis pass, gifsicle, opusenc) the
      // estimate does, and failing that the last measured ratio stays.
      let r = null;
      if (j.written != null && s && j.progress > 0.03) r = j.written / (s * j.progress);
      else if (est && s) r = est / s;
      else if (starting) r = 1;
      if (r != null) r = Math.min(1.5, Math.max(0.005, r));
      if (starting) {
        this.ratio.to(r, 'smooth');
        this.done.set(j.progress || 0);
        this.glide = { p: j.progress || 0, t: performance.now(), rate: 0 };
        this.live = true;
        this.cache.readout = null;
        this.$.readout.innerHTML = '<div class="big live"><span class="n"></span><span class="u">%</span></div><div class="sub live"></div>';
        this.$.big = this.$.readout.firstChild;
        this.$.num = this.$.big.firstChild;
        this.$.sub = this.$.readout.lastChild;
        this.lastPct = -1;
        this.drawLive(this.done.x);
      } else if (r != null) {
        this.ratio.to(r, 'smooth');
      }
      this.track(j.progress || 0, j.eta);
    }

    /** A poll's progress for the glide: the rate is measured between changes (ffmpeg reports about twice a
        second, polls come four times), so it doesn't flicker between zero and double. */
    track(p, eta) {
      const g = this.glide;
      const now = performance.now();
      if (p < g.p - 0.02) {
        // A retry restarted the progress: ease back on smooth.
        Object.assign(g, { p, t: now, rate: 0 });
        this.done.to(p, 'smooth');
      } else if (p > g.p) {
        const measured = (p - g.p) / Math.max(0.05, (now - g.t) / 1000);
        g.rate = g.rate ? g.rate * 0.6 + measured * 0.4 : measured;
        g.p = p;
        g.t = now;
      }
      if (!g.rate && eta > 0 && p > 0) g.rate = (1 - p) / eta;
      const sub = this.$.sub;
      const left = eta != null ? U.left(eta) : '';
      if (sub && sub.textContent !== left) sub.textContent = left;
    }

    /** Where the glide wants --done this frame: the last report plus the measured rate, never past one second of
        prediction, never backwards. */
    glideTarget(now) {
      const g = this.glide;
      if (!g) return this.done.x;
      const ahead = g.rate * Math.min(1, (now - g.t) / 1000);
      return Math.max(this.done.x, Math.min(0.995, g.p + ahead));
    }

    /** The running readout: percent in numerals that tighten from loose to dense as the press travels. */
    drawLive(p) {
      const big = this.$.big;
      if (!big) return;
      const n = Math.floor(Math.min(1, p) * 100 + 1e-6);
      if (n !== this.lastPct) { this.$.num.textContent = n; this.lastPct = n; }
      const k = Math.min(1, Math.max(0, p));
      big.style.fontWeight = Math.round(300 + 440 * k);
      big.style.fontStretch = `${(122 - 47 * k).toFixed(1)}%`;
    }

    /** Every state but running and the payoff: the slab at rest. */
    rest(j, mode, first) {
      this.glide = null;
      this.live = false;
      let done = 0;
      let ratio = 1;
      if (mode === 'pressed' || mode === 'over') { done = 1; ratio = M.ratio(j) ?? 1; }
      if (first || Motion.reduced) { this.done.set(done); this.ratio.set(ratio); }
      else {
        // A cancelled or failed run lets the material spring back; nothing was pressed.
        if (this.done.target !== done) this.done.to(done, 'smooth');
        if (this.ratio.target !== ratio) this.ratio.to(ratio, 'smooth');
      }
      this.freed(mode === 'pressed' ? M.delta(j) : null);
    }

    freed(delta) {
      const html = delta != null && delta < 0 ? `−${pct(-delta)}` : '';
      if (this.cache.freed !== html) { this.cache.freed = html; this.$.freed.textContent = html; }
    }

    patchText(j, mode) {
      if (!this.live) {
        const [big, sub] = readoutHTML(j, mode);
        if (this.put('readout', this.$.readout, big + sub)) { this.$.big = null; this.$.sub = null; }
      }
      this.put('status', this.$.status, statusHTML(j, this.expanded));
      this.put('actions', this.$.actions, actionsHTML(j));
      this.patchLog(j);
    }

    patchLog(j) {
      const show = j.status === 'error' && this.expanded && j.log;
      let wrap = this.el.querySelector('.log-wrap');
      if (show && !wrap) {
        wrap = U.el(`<div class="log-wrap"><pre class="log"></pre><button class="icon copy" data-act="copylog" title="Copy the output" aria-label="Copy the output">${Icons.copy}</button></div>`);
        this.el.appendChild(wrap);
      }
      if (show && wrap.firstChild.textContent !== j.log) wrap.firstChild.textContent = j.log;
      if (!show && wrap) wrap.remove();
      this.el.classList.toggle('has-log', !!show);
    }

    /** The payoff when a conversion finishes: the ram completes its stroke, the raw part is gone, the pressed slab
        lands long and springs back to its true length, the saving slides into the hollow, the numerals finish
        tightening and the thumbnail drops into place. `instant` jumps to the end (off screen, reduced motion). */
    async finish(instant) {
      const mode = laneMode(this.job);
      if (mode !== 'pressed' && mode !== 'over') return this.unland();   // it changed again while waiting its turn
      const lane = this.$.lane;
      if (instant) {
        this.live = false;
        this.done.set(1);
        this.ratio.set(M.ratio(this.job) ?? 1);
        this.setMode(lane, mode);
      } else {
        // The ram completes its stroke (a short one: the last report was close to the end), the numerals reach 100.
        this.live = true;
        if (this.done.x < 0.985) await this.done.to(1, 'snappy').done();
        else this.done.set(1);
        if (laneMode(this.job) !== mode) return this.unland();
        const r = M.ratio(this.job) ?? 1;
        this.live = false;
        this.setMode(lane, mode);
        // Land a touch long (about 22 %) and spring back: an outward kick on the settle spring. When the running
        // ratio was far off (no bytes or estimate to go on), the slab just presses down to its size instead.
        if (Math.abs(this.ratio.x - r) < 0.3 * r) this.ratio.follow(this.ratio.x).to(r, 'settle', { v: 5.1 * r });
        else this.ratio.to(r, 'smooth');
        const th = this.$.thumb;
        Motion.animate(-3, 0, { response: 0.32, damping: 0.55, onUpdate: (y) => { th.style.transform = y ? `translateY(${y}px)` : ''; } });
      }
      const j = this.job;
      this.landing = false;
      this.freed(mode === 'pressed' ? M.delta(j) : null);
      this.cache.readout = null;
      this.patchText(j, mode);
      if (!instant && mode === 'pressed') {
        const f = this.$.freed;
        Motion.animate(0, 1, { preset: 'smooth', onUpdate: (x) => { f.style.opacity = x; f.style.transform = x < 1 ? `translateX(${(1 - x) * -14}px)` : ''; } });
      }
    }

    /** The payoff was overtaken (retried, removed from done): draw whatever the job is now. */
    unland() {
      this.landing = false;
      this.live = false;
      this.cache.readout = null;
      this.patch(this.job, this.fp);
    }

    /** File added: the row fades in and its slab extrudes from the left to its footprint. */
    extrude(delay) {
      this.entering = true;
      this.orig.set(0);
      this.el.style.opacity = '0';
      setTimeout(() => {
        this.entering = false;
        Motion.animate(0, 1, { preset: 'smooth', onUpdate: (x) => { this.el.style.opacity = x < 1 ? x : ''; } });
        this.orig.to(this.fp, 'snappy');
      }, delay);
    }

    /** Removed: the slab collapses to its left edge and the row fades; the queue closes the gap around it. */
    leave(top) {
      const el = this.el;
      el.style.top = `${top}px`;
      el.classList.add('leaving');
      el.classList.remove('sel');
      this.live = false;
      const fp = this.orig.x;
      Motion.animate(1, 0, {
        response: 0.16, damping: 1,
        onUpdate: (x) => { el.style.opacity = x; this.$.lane.style.setProperty('--orig', (fp * x).toFixed(4)); },
        onDone: () => el.remove(),
      });
    }
  }

  window.Row = Object.assign(Row, { footprint });
})();
