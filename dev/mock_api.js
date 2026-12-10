/* A fake window.pywebview.api for developing ui/ in a browser. Served by dev/preview.py, never shipped.

   It follows converter/api.py: an in-memory queue whose jobs "convert" over time, with real plans and estimates
   from converter.tasks (POST /__plan) and real before/after frames, audio and video from ffmpeg (/__fixture/...).

   URL parameters:
     scene=empty|setup|queue|ready|running|done|states|compare|compare-audio|compare-image|trim|many   (default queue)
     theme=dark|light   forces a theme through <html data-theme>
     paused=1           freezes the simulation (stable screenshots)
     speed=N            simulation speed multiplier
     update=1           pretend a newer release exists
   Scenes that open a sheet call window.__ui.openCompare(id) / openTrim(id), which the UI exposes for tools. */
'use strict';
(() => {
  const P = new URLSearchParams(location.search);
  const SCENE = P.get('scene') || 'queue';
  const PAUSED = P.get('paused') === '1';
  const SPEED = Number(P.get('speed') || 1);
  if (P.get('theme')) document.documentElement.dataset.theme = P.get('theme');

  const log = (...a) => console.debug('[mock]', ...a);
  const clone = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k.startsWith('_') ? undefined : v)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let idn = 0;
  const rid = () => (++idn).toString(16).padStart(12, 'a0f3c9e1b7d5');

  const M = {
    rev: 0, jobs: new Map(), settings: null, defaults: null, qnames: [], tfk: {}, toolsRev: 0,
    missing: [], fetch: { active: null, done: 0, total: 0, error: null, failed: null, queue: [] },
    caps: {
      ffmpeg: true, opusenc: true, gifsicle: false, nvenc: { h264: true, hevc: true, av1: true }, gpu_name: 'NVIDIA GeForce RTX 4070 SUPER',
      encoders: ['aac', 'flac', 'libmp3lame', 'libopus', 'libsvtav1', 'libwebp_anim', 'libx264', 'libx265', 'mjpeg'],
      missing_encoders: [],
    },
    sources: {
      ffmpeg: { label: 'ffmpeg 9.0.2 (gyan.dev full build)', size: 99_000_000 },
      opusenc: { label: 'opus-tools 0.2 (Xiph.Org)', size: 1_050_000 },
      gifsicle: { label: 'gifsicle 1.95', size: 230_000 },
    },
    chrome: null, calls: [],
  };
  window.__mock = M;

  function merge(base, over) {
    const out = structuredClone(base);
    for (const [k, v] of Object.entries(over || {})) {
      if (k in out && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) && v && typeof v === 'object' && !Array.isArray(v)) out[k] = merge(out[k], v);
      else if (k in out) out[k] = v;
    }
    return out;
  }
  function bump(j, patch) { Object.assign(j, patch || {}); j.rev = ++M.rev; }

  // ── thumbnails, painted once ────────────────────────────────────────────
  function paint(kind) {
    const c = document.createElement('canvas');
    c.width = 180; c.height = 120;
    const g = c.getContext('2d');
    const lin = (x0, y0, x1, y1, stops) => { const l = g.createLinearGradient(x0, y0, x1, y1); stops.forEach(([o, col]) => l.addColorStop(o, col)); return l; };
    if (kind === 'game') {
      g.fillStyle = lin(0, 0, 0, 120, [[0, '#2a3d52'], [0.55, '#c98d5a'], [0.56, '#3b3430'], [1, '#1d1a18']]); g.fillRect(0, 0, 180, 120);
      g.fillStyle = '#231f1d';
      [[8, 40, 26, 30], [38, 30, 20, 40], [120, 36, 30, 34], [152, 26, 22, 44]].forEach(([x, y, w, h]) => g.fillRect(x, y, w, h));
      g.fillStyle = '#e8e2d6'; g.fillRect(88, 58, 4, 1); g.fillRect(89.5, 56, 1, 5);
      g.fillStyle = 'rgba(255,255,255,.8)'; g.fillRect(6, 104, 34, 6); g.fillStyle = '#7fd1b0'; g.fillRect(6, 104, 26, 6);
    } else if (kind === 'gif') {
      g.fillStyle = lin(0, 0, 180, 120, [[0, '#f1c27d'], [1, '#c26a3d']]); g.fillRect(0, 0, 180, 120);
      g.fillStyle = '#5b3a29'; g.beginPath(); g.arc(90, 70, 34, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#f7e7cf'; g.beginPath(); g.arc(78, 64, 7, 0, Math.PI * 2); g.arc(102, 64, 7, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#1b1310'; g.beginPath(); g.arc(78, 65, 3, 0, Math.PI * 2); g.arc(102, 65, 3, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.ellipse(90, 86, 9, 6, 0, 0, Math.PI * 2); g.fill();
    } else if (kind === 'cover') {
      g.fillStyle = lin(0, 0, 0, 120, [[0, '#0f2a2e'], [1, '#081416']]); g.fillRect(0, 0, 180, 120);
      g.fillStyle = '#16393c'; g.beginPath(); g.moveTo(0, 120); g.lineTo(80, 50); g.lineTo(100, 50); g.lineTo(180, 120); g.fill();
      g.strokeStyle = '#f2c14e'; g.lineWidth = 2; g.setLineDash([8, 8]); g.beginPath(); g.moveTo(90, 52); g.lineTo(90, 120); g.stroke();
      g.fillStyle = '#f2c14e'; g.beginPath(); g.arc(132, 30, 9, 0, Math.PI * 2); g.fill();
    } else if (kind === 'shot') {
      g.fillStyle = '#1f2329'; g.fillRect(0, 0, 180, 120);
      g.fillStyle = '#2b3038'; g.fillRect(0, 0, 40, 120);
      const cols = ['#c678dd', '#61afef', '#98c379', '#e5c07b', '#abb2bf'];
      for (let i = 0; i < 12; i++) { g.fillStyle = cols[(i * 7) % 5]; g.fillRect(48 + (i % 3) * 8, 8 + i * 9, 30 + ((i * 37) % 80), 3); }
    } else if (kind === 'home') {
      g.fillStyle = lin(0, 0, 180, 120, [[0, '#6c7a5e'], [1, '#3e4536']]); g.fillRect(0, 0, 180, 120);
      for (let i = 0; i < 900; i++) { g.fillStyle = `rgba(255,255,255,${Math.random() * 0.08})`; g.fillRect(Math.random() * 180, Math.random() * 120, 1, 1); }
      g.fillStyle = 'rgba(255,240,200,.9)'; g.font = '10px sans-serif'; g.fillText('JUL 14 2009', 112, 112);
    }
    return c.toDataURL('image/jpeg', 0.86);
  }
  const THUMB = {};

  // ── media fixtures ──────────────────────────────────────────────────────
  const base = (kind) => ({
    kind, size: 0, duration: 0, format: '', bitrate: null, tags: {}, has_cover: false, cover_index: null,
    audio_tracks: 0, audio_codecs: [], has_subs: false,
  });
  const vinfo = (o) => Object.assign(base('video'), {
    format: 'mov,mp4,m4a,3gp,3g2,mj2', audio_tracks: 1, audio_codecs: ['aac'], video_index: 0, vcodec: 'h264',
    width: 1920, height: 1080, fps: 60, bit_depth: 8, pix_fmt: 'yuv420p', hdr: false, frames: null,
    acodec: 'aac', sample_rate: 48000, channels: 2, abitrate: 160000, audio_bits: null,
  }, o);
  const ginfo = (o) => Object.assign(base('gif'), {
    format: 'gif', video_index: 0, vcodec: 'gif', width: 640, height: 480, fps: 25, bit_depth: 8, pix_fmt: 'bgra', frames: 100, duration: 4,
  }, o);
  const ainfo = (o) => Object.assign(base('audio'), {
    format: 'flac', audio_tracks: 1, audio_codecs: ['flac'], acodec: 'flac', sample_rate: 96000, channels: 2,
    abitrate: null, audio_bits: 24, has_cover: true, cover_index: 1,
  }, o);
  const iinfo = (o) => Object.assign(base('image'), {
    format: 'png_pipe', video_index: 0, vcodec: 'png', width: 2560, height: 1440, bit_depth: 8, pix_fmt: 'rgb24',
  }, o);

  const CATALOG = {
    valorant: ['D:\\Videos\\Valorant\\Valorant 2026-12-09 21-14.mp4', '', vinfo({ size: 312_418_304, duration: 94.3, audio_tracks: 2, audio_codecs: ['aac', 'aac'], bitrate: 27_700_000 }), 'game'],
    reaction: ['D:\\Videos\\clips\\reaction.gif', '', ginfo({ size: 2_422_210 }), 'gif'],
    t1: ['D:\\Music\\Lumen Park - Night Drive\\01 Headlights.flac', 'Lumen Park - Night Drive', ainfo({ size: 98_204_331, duration: 214.6, tags: { artist: 'Lumen Park', title: 'Headlights', album: 'Night Drive', track: '1' } }), 'cover'],
    t2: ['D:\\Music\\Lumen Park - Night Drive\\02 Overpass.flac', 'Lumen Park - Night Drive', ainfo({ size: 86_119_040, duration: 187.2, tags: { artist: 'Lumen Park', title: 'Overpass', album: 'Night Drive', track: '2' } }), 'cover'],
    t3: ['D:\\Music\\Lumen Park - Night Drive\\03 밤의 끝.flac', 'Lumen Park - Night Drive', ainfo({ size: 115_430_912, duration: 251.9, tags: { artist: 'Lumen Park', title: '밤의 끝', album: 'Night Drive', track: '3' } }), 'cover'],
    camcorder: ['D:\\Videos\\old\\camcorder_2009.mts', '', vinfo({ size: 184_320_000, duration: 312.4, width: 1440, height: 1080, fps: 29.97, format: 'mpegts', audio_codecs: ['ac3'], acodec: 'ac3' }), 'home'],
    shot: ['D:\\Pictures\\Screenshots\\Screenshot 2026-12-08 141502.png', '', iinfo({ size: 4_812_400 }), 'shot'],
    clip2: ['D:\\Videos\\Valorant\\Valorant 2026-12-10 00-02.mp4', '', vinfo({ size: 148_903_552, duration: 41.7, audio_tracks: 2, audio_codecs: ['aac', 'aac'] }), 'game'],
    replay: ['D:\\Videos\\Replays\\Replay 2026-12-07 23-51-08.mkv', '', vinfo({ size: 187_220_000, duration: 30.0, width: 2560, height: 1440, format: 'matroska,webm', audio_codecs: ['opus'], acodec: 'opus' }), 'game'],
    session: ['D:\\Videos\\Session 2026-12-06 01-02.mp4', '', vinfo({ size: 2_910_000_000, duration: 2827, audio_tracks: 2, audio_codecs: ['aac', 'aac'] }), 'game'],
    t4: ['D:\\Music\\Lumen Park - Night Drive\\04 새벽 세 시.flac', 'Lumen Park - Night Drive', ainfo({ size: 31_220_000, duration: 280.4, audio_bits: 16, sample_rate: 44100, tags: { artist: 'Lumen Park', title: '새벽 세 시', album: 'Night Drive', track: '4' } }), 'cover'],
    intro: ['D:\\Videos\\clips\\intro-loop.gif', '', ginfo({ size: 1_204_000, width: 480, height: 270, frames: 50, duration: 2.0 }), 'gif'],
    aep: ['D:\\Projects\\project-final.aep', '', base('video'), null],
  };

  function makeJob(key, extra = {}) {
    const [path, rel_dir, info, thumb] = CATALOG[key];
    const kind = info.kind;
    const tasks = M.tfk[kind] || [kind];
    return {
      id: rid(), path, name: path.split('\\').pop(), rel_dir, kind, task: tasks[0], tasks, info: structuredClone(info),
      thumb: THUMB[thumb] || null, trim: null, status: 'ready', progress: 0, stage: '', eta: null, speed: null,
      error: null, hint: null, log: '', notes: [], warning: null, out: null, out_size: null, written: null, summary: null,
      estimate: null, size: info.size, started: null, finished: null, rev: 0, _secs: 8, _ratio: null, ...extra,
    };
  }
  function add(key, extra) { const j = makeJob(key, extra); M.jobs.set(j.id, j); bump(j); return j; }

  function outPath(j) {
    const s = M.settings;
    const ext = j.task === 'video' ? '.' + s.video.container
      : j.task === 'gif' ? { gif: '.gif', webp: '.webp', mp4: '.mp4' }[s.gif.format]
        : j.task === 'audio' ? { opus: '.opus', mp3: '.mp3', aac: '.m4a', flac: '.flac' }[s.audio.format]
          : { webp: '.webp', avif: '.avif', jpg: '.jpg', png: '.png' }[s.image.format];
    const dir = s.output.mode === 'folder' && s.output.folder ? s.output.folder + (j.rel_dir ? '\\' + j.rel_dir : '') : j.path.slice(0, j.path.lastIndexOf('\\'));
    const stem = j.name.slice(0, j.name.lastIndexOf('.'));
    const same = j.name.toLowerCase().endsWith(ext);
    return `${dir}\\${stem}${same ? ' (compressed)' : ''}${ext}`;
  }

  // ── planning through the real planners ──────────────────────────────────
  async function plans(jobs) {
    if (!jobs.length) return [];
    const body = jobs.map((j) => ({ task: j.task, info: j.info, settings: M.settings[j.task], trim: j.trim, caps: M.caps }));
    const r = await fetch('/__plan', { method: 'POST', body: JSON.stringify(body) });
    return r.json();
  }

  // ── the simulated queue ─────────────────────────────────────────────────
  const HEAVY = new Set(['video', 'gif']);
  let last = performance.now();
  function tick() {
    const now = performance.now();
    const dt = ((now - last) / 1000) * SPEED;
    last = now;
    if (PAUSED) return;
    const jobs = [...M.jobs.values()];
    let heavy = jobs.filter((j) => j.status === 'running' && HEAVY.has(j.task)).length;
    let light = jobs.filter((j) => j.status === 'running' && !HEAVY.has(j.task)).length;
    for (const j of jobs) {
      if (j.status !== 'queued') continue;
      if (HEAVY.has(j.task)) { if (heavy >= 1) continue; heavy++; } else { if (light >= 4) continue; light++; }
      bump(j, { status: 'running', started: Date.now() / 1000, stage: 'Starting' });
    }
    for (const j of jobs) {
      if (j.status === 'probing' && j._probeAt && now >= j._probeAt) bump(j, { status: 'ready', ...j._probed });
      if (j.status !== 'running') continue;
      const p = Math.min(1, j.progress + dt / j._secs);
      const twoPass = j.task === 'video' && M.settings.video.mode === 'size' && M.settings.video.encoder === 'cpu';
      const stage = twoPass && p < 0.3 ? 'Analyzing' : j.task === 'audio' && p < 0.15 && M.settings.audio.format === 'opus' && j.info.acodec !== 'flac' ? 'Decoding' : 'Encoding';
      if (j._failAt && p >= j._failAt) {
        bump(j, { status: 'error', error: j._error, log: j._log, hint: j._hint || null, eta: null, written: null, finished: Date.now() / 1000 });
        continue;
      }
      if (p >= 1) {
        const size = j._outSize ?? Math.round(j.info.size * (j._ratio ?? 0.2));
        bump(j, { status: 'done', progress: 1, stage: 'Done', eta: null, written: null, out: outPath(j), out_size: size, finished: Date.now() / 1000 });
        continue;
      }
      const speed = j.task === 'video' ? 4.6 + Math.sin(now / 900) * 0.4 : j.task === 'audio' ? 38 : 2.2;
      const final = j._outSize ?? Math.round(j.info.size * (j._ratio ?? 0.2));
      // ffmpeg reports bytes written; opusenc doesn't (the real queue may leave it null for Opus).
      const written = j.task === 'audio' && M.settings.audio.format === 'opus' ? null : Math.round(final * p * (0.9 + 0.1 * Math.sin(p * 9)));
      bump(j, { progress: p, stage, speed, written, eta: (1 - p) * j._secs / SPEED });
    }
    M.fetchTick?.(dt);
  }
  setInterval(tick, 100);

  // ── scenes ──────────────────────────────────────────────────────────────
  async function buildScene() {
    const s = M.settings;
    const done = (key, extra = {}) => add(key, { status: 'done', progress: 1, stage: 'Done', ...extra });
    if (SCENE === 'empty') return;
    if (SCENE === 'setup') { M.missing = ['ffmpeg', 'opusenc']; M.caps.ffmpeg = false; M.caps.opusenc = false; return; }

    const discord = { video: { mode: 'size', target_mb: 25 } };
    M.settings = merge(s, discord);

    if (SCENE === 'queue' || SCENE === 'compare' || SCENE === 'compare-audio' || SCENE === 'compare-image') {
      const v = done('valorant', { _outSize: 24_612_904 });
      const g = add('reaction', { status: 'running', progress: 0.62, stage: 'Encoding', speed: 2.4, eta: 4.1, started: Date.now() / 1000 - 6.6, _secs: 30, _outSize: 1_870_412 });
      const t1 = add('t1', { _ratio: 0.034 });
      const t2 = add('t2', { _ratio: 0.034 });
      const t3 = add('t3', { _ratio: 0.034 });
      const cam = add('camcorder', {
        status: 'error', error: 'Error while decoding stream #0:0: Invalid data found when processing input',
        log: '[h264 @ 000001f7c2a8e340] error while decoding MB 61 33, bytestream -9\n[h264 @ 000001f7c2a8e340] concealing 1520 DC, 1520 AC, 1520 MV errors in P frame\n[mpegts @ 000001f7c29b1d00] Packet corrupt (stream = 0, dts = 2701350).\nError while decoding stream #0:0: Invalid data found when processing input',
      });
      const shot = add('shot', { _ratio: 0.09 });
      if (SCENE !== 'queue') {
        // Everything finished, so each kind of compare has something to open.
        for (const j of [g, t1, t2, t3, shot]) {
          const size = j._outSize ?? Math.round(j.info.size * j._ratio);
          bump(j, { status: 'done', progress: 1, stage: 'Done', speed: null, eta: null, out_size: size });
        }
      }
      M.sceneOpen = SCENE === 'compare' ? ['openCompare', v.id] : SCENE === 'compare-audio' ? ['openCompare', t3.id]
        : SCENE === 'compare-image' ? ['openCompare', shot.id] : null;
      void cam;
    } else if (SCENE === 'ready' || SCENE === 'trim') {
      const v = add('valorant', { _outSize: 24_612_904 });
      add('clip2', { _outSize: 13_800_221 });
      add('reaction', { _outSize: 1_870_412 });
      add('t1', { _ratio: 0.034 }); add('t2', { _ratio: 0.034 }); add('t3', { _ratio: 0.034 });
      add('shot', { _ratio: 0.09 });
      if (SCENE === 'trim') M.sceneOpen = ['openTrim', v.id];
    } else if (SCENE === 'running') {
      add('valorant', { status: 'running', progress: 0.41, stage: 'Encoding', speed: 4.8, eta: 21, started: Date.now() / 1000 - 14, _secs: 40, _outSize: 24_612_904 });
      add('reaction', { status: 'queued', stage: 'Waiting', _outSize: 1_870_412 });
      add('t1', { status: 'running', progress: 0.72, stage: 'Encoding', speed: 38, eta: 2, _secs: 9, _ratio: 0.034 });
      add('t2', { status: 'running', progress: 0.55, stage: 'Encoding', speed: 41, eta: 3, _secs: 9, _ratio: 0.034 });
      add('t3', { status: 'running', progress: 0.18, stage: 'Encoding', speed: 36, eta: 8, _secs: 11, _ratio: 0.034 });
      add('shot', { status: 'done', progress: 1, stage: 'Done', _ratio: 0.09 });
    } else if (SCENE === 'done') {
      done('valorant', { _outSize: 24_612_904 });
      done('clip2', { _outSize: 13_800_221 });
      done('reaction', { _outSize: 1_870_412 });
      done('t1', { _ratio: 0.034 }); done('t2', { _ratio: 0.034 }); done('t3', { _ratio: 0.034 });
      done('shot', { _ratio: 1.18, _larger: true });
    } else if (SCENE === 'states') {
      // One row per status, for reviewing every state at once.
      add('valorant', { status: 'probing', info: null, kind: null, tasks: [], task: null, thumb: null });
      add('clip2', { trim: [42.0, 118.0], _outSize: 13_800_221 });
      add('t4', { status: 'queued', stage: 'Waiting', _ratio: 0.034 });
      add('replay', { status: 'running', progress: 0.34, stage: 'Encoding', speed: 3.1, eta: 94, started: Date.now() / 1000 - 48, written: 3_900_000, _secs: 140, _outSize: 21_000_000 });
      done('shot', { _ratio: 0.086 });
      done('intro', { _ratio: 1.05 });
      add('replay', {
        status: 'error', error: 'OpenEncodeSessionEx failed: out of memory (10): (no details)',
        hint: { text: 'The GPU encoder is busy or unavailable. Another app, like OBS, may be using it.', action: 'retry_cpu' },
        log: '[hevc_nvenc @ 0000021c4a0e8f40] OpenEncodeSessionEx failed: out of memory (10): (no details)\n[hevc_nvenc @ 0000021c4a0e8f40] No capable devices found\n[vost#0:0/hevc_nvenc @ 0000021c4a2d1b00] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.\nConversion failed!',
      });
      add('camcorder', {
        status: 'error', error: 'Error while decoding stream #0:0: Invalid data found when processing input',
        hint: { text: 'Part of this file is damaged, so ffmpeg stopped reading it.', action: null },
        log: '[h264 @ 000001f7c2a8e340] error while decoding MB 61 33, bytestream -9\nError while decoding stream #0:0: Invalid data found when processing input',
      });
      add('session', {});
      add('t3', { status: 'cancelled', stage: 'Cancelled', _ratio: 0.034 });
      done('t1', { stage: 'Skipped (already exists)', _skip: true });
      add('aep', { status: 'unsupported', error: 'Not a media file ffmpeg can read', info: null, kind: null, tasks: [], task: null, thumb: null });
    } else if (SCENE === 'many') {
      for (let n = 0; n < 6; n++) add(n % 2 ? 'clip2' : 'valorant', { _outSize: 20_000_000 });
      for (let n = 0; n < 30; n++) add(['t1', 't2', 't3'][n % 3], { _ratio: 0.034 });
      add('reaction'); add('shot');
    }
    // Finished jobs carry the plan summary and their output, like the real queue.
    const fin = [...M.jobs.values()].filter((j) => ['done', 'running', 'queued'].includes(j.status));
    const res = await plans(fin);
    fin.forEach((j, i) => {
      const r = res[i] || {};
      const extra = { summary: r.summary || null, estimate: j.status === 'queued' ? null : r.estimate || null };
      if (j.status === 'done' && j._skip) {
        extra.out = null; extra.out_size = null;
      } else if (j.status === 'done') {
        extra.out = outPath(j);
        extra.out_size = j._outSize ?? Math.round(j.info.size * (j._ratio ?? 0.2));
        extra.finished = Date.now() / 1000;
      }
      bump(j, extra);
    });
  }

  // ── the API ─────────────────────────────────────────────────────────────
  const api = {
    async init() {
      return {
        settings: structuredClone(M.settings), defaults: structuredClone(M.defaults), quality_names: M.qnames,
        version: M.version, repo: M.repo, platform: { win11: true }, ...(await api.tools_info()),
      };
    },
    async tools_info() {
      return { caps: structuredClone(M.caps), missing: [...M.missing], sources: structuredClone(M.sources), tools_rev: M.toolsRev };
    },
    async fetch_tools(names) {
      names = names.filter((n) => M.sources[n]);
      if (M.fetch.active || !names.length) return false;
      M.fetch = { active: names[0], done: 0, total: M.sources[names[0]].size, error: null, failed: null, queue: [...names] };
      M.fetchTick = (dt) => {
        const f = M.fetch;
        if (!f.active) return;
        f.done = Math.min(f.total, f.done + dt * 14_000_000);
        if (f.done >= f.total) {
          const name = f.active;
          f.queue = f.queue.filter((n) => n !== name);
          M.missing = M.missing.filter((n) => n !== name);
          M.caps[name === 'ffmpeg' ? 'ffmpeg' : name] = true;
          if (f.queue.length) Object.assign(f, { active: f.queue[0], done: 0, total: M.sources[f.queue[0]].size });
          else { f.active = null; M.toolsRev++; }
        }
      };
      return true;
    },
    async cancel_fetch() { Object.assign(M.fetch, { active: null, error: 'Download cancelled', failed: M.fetch.active, queue: [] }); M.toolsRev++; },
    async check_update() { return P.get('update') === '1' ? { version: '1.1.0', url: `https://github.com/${M.repo}/releases/tag/v1.1.0` } : null; },
    async open_url(url) { log('open_url', url); M.calls.push(['open_url', url]); },

    async poll(since = 0) {
      return {
        rev: M.rev, ids: [...M.jobs.keys()],
        jobs: [...M.jobs.values()].filter((j) => j.rev > since).map(clone),
        fetch: { ...M.fetch, queue: [...M.fetch.queue] }, tools_rev: M.toolsRev,
      };
    },
    async add_paths(paths) {
      if (!M.caps.ffmpeg) return { added: 0, skipped: 0, needs_ffmpeg: true };
      let added = 0;
      for (const p of paths) {
        const key = Object.keys(CATALOG).find((k) => CATALOG[k][0] === p);
        if (!key) continue;
        // Like the real queue: nothing is known about a file until ffprobe has read it.
        const j = add(key, { status: 'probing', _probeAt: performance.now() + 500 + added * 120 });
        Object.assign(j, { _probed: { info: j.info, kind: j.kind, tasks: j.tasks, task: j.task, thumb: j.thumb }, info: null, kind: null, tasks: [], task: null, thumb: null });
        added++;
      }
      return { added, skipped: paths.length - added };
    },
    async pick_files() { return api.add_paths([CATALOG.clip2[0], CATALOG.reaction[0]]); },
    async pick_folder() { return api.add_paths([CATALOG.t1[0], CATALOG.t2[0], CATALOG.t3[0]]); },
    async choose_output_folder() {
      const folder = 'D:\\Converted';
      const recent = [folder, ...(M.settings.output.recent || []).filter((r) => r !== folder)].slice(0, 5);
      M.settings = merge(M.settings, { output: { mode: 'folder', folder, recent } });
      return structuredClone(M.settings);
    },
    async set_task(id, task) {
      const j = M.jobs.get(id);
      if (j && j.tasks.includes(task) && ['ready', 'done', 'error', 'cancelled'].includes(j.status)) bump(j, { task, status: 'ready', progress: 0, error: null, warning: null, notes: [] });
    },
    async set_trim(id, start, end) {
      const j = M.jobs.get(id);
      if (!j || ['queued', 'running'].includes(j.status)) return;
      const dur = j.info?.duration || 0;
      start = Math.max(0, Number(start) || 0);
      end = end == null || end === '' ? null : Number(end);
      if (end != null && end >= dur - 0.05) end = null;
      bump(j, { trim: start < 0.05 && end == null ? null : [Math.round(start * 1000) / 1000, end == null ? null : Math.round(end * 1000) / 1000] });
    },
    async remove(ids) {
      await api.cancel(ids);
      for (const id of ids) { const j = M.jobs.get(id); if (j && j.status !== 'running') M.jobs.delete(id); }
      M.rev++;
    },
    async clear(which) {
      for (const [id, j] of [...M.jobs]) {
        if (which === 'finished' && j.status === 'done') M.jobs.delete(id);
        else if (which === 'all' && !['running', 'queued'].includes(j.status)) M.jobs.delete(id);
      }
      M.rev++;
    },
    async start(ids = null, overrides = null) {
      if (overrides) log('start with overrides', ids, overrides);
      let n = 0;
      for (const j of M.jobs.values()) {
        const ok = ids == null ? j.status === 'ready' : ids.includes(j.id) && ['ready', 'error', 'cancelled', 'done'].includes(j.status);
        if (!ok || !j.task) continue;
        bump(j, { status: 'queued', progress: 0, stage: 'Waiting', eta: null, error: null, log: '', warning: null, notes: [], out: null, out_size: null, written: null, estimate: null, hint: null, _failAt: j.name.endsWith('.mts') ? 0.35 : null, _error: j.error || 'Error while decoding stream #0:0: Invalid data found when processing input', _log: j.log, _hint: j.hint });
        n++;
      }
      const res = await plans([...M.jobs.values()].filter((j) => j.status === 'queued'));
      // Like the real queue, the run's estimate arrives with its plan (the real one sets it when the job starts).
      [...M.jobs.values()].filter((j) => j.status === 'queued').forEach((j, i) => bump(j, { summary: res[i]?.summary || null, estimate: res[i]?.estimate || null }));
      return n;
    },
    async cancel(ids = null) {
      for (const j of M.jobs.values()) {
        if (ids != null && !ids.includes(j.id)) continue;
        if (j.status === 'queued') bump(j, { status: 'ready', stage: '', progress: 0 });
        else if (j.status === 'running') bump(j, { status: 'cancelled', stage: 'Cancelled', eta: null, finished: Date.now() / 1000 });
      }
    },
    async reorder(ids) {
      const listed = ids.filter((id) => M.jobs.has(id));
      const rest = [...M.jobs.keys()].filter((id) => !listed.includes(id));
      const next = new Map();
      for (const id of [...listed, ...rest]) next.set(id, M.jobs.get(id));
      M.jobs = next;
      M.rev++;
    },
    async save_settings(patch) { M.settings = merge(M.settings, patch); return structuredClone(M.settings); },
    async preview() {
      const jobs = [...M.jobs.values()].filter((j) => ['ready', 'error', 'cancelled'].includes(j.status) && j.task && j.info);
      const res = await plans(jobs);
      const out = {};
      jobs.forEach((j, i) => { out[j.id] = res[i]; });
      return out;
    },
    async reveal(path) { log('reveal', path); M.calls.push(['reveal', path]); return true; },
    async open_path(path) { log('open_path', path); M.calls.push(['open_path', path]); return true; },
    async copy_file(id) { log('copy_file', id); M.calls.push(['copy_file', id]); return !!M.jobs.get(id)?.out; },
    async media_url(id, which = 'src') {
      const j = M.jobs.get(id);
      if (!j) return null;
      if (which === 'out' && j.status !== 'done') return null;
      if (j.kind === 'audio' || j.task === 'audio') return `/__fixture/audio-${which}`;
      return '/__fixture/video';
    },
    async frame(id, t) { return `/__fixture/frame-src?t=${Number(t) || 0}`; },
    async compare_info(id) {
      const j = M.jobs.get(id);
      if (!j || j.status !== 'done' || !j.out) return null;
      const outLabel = (j.out.split('.').pop() || '').toUpperCase();
      const lab = { MP4: M.settings.video.codec === 'h264' ? 'H.264' : M.settings.video.codec === 'av1' ? 'AV1' : 'HEVC', MKV: 'HEVC', OPUS: 'Opus', WEBP: 'WebP', M4A: 'AAC' }[outLabel] || outLabel;
      const srcLab = { h264: 'H.264', hevc: 'HEVC', gif: 'GIF', png: 'PNG', flac: 'FLAC' }[j.info.vcodec || j.info.acodec] || (j.info.vcodec || j.info.acodec || '').toUpperCase();
      if (j.task === 'audio') {
        // Like the backend: audio sides carry the cover art as `frame`; unplayable sources get a FLAC decode.
        return {
          mode: 'audio', still: false, duration: 30, offset: 0, fps: null, frames: null,
          src: { url: '/__fixture/audio-src', frame: '/__fixture/cover', size: j.info.size, width: null, height: null, label: srcLab, playable: true, transcoded: false },
          out: { url: '/__fixture/audio-out', frame: '/__fixture/cover', size: j.out_size, width: null, height: null, label: lab, playable: true, transcoded: false },
        };
      }
      if (j.kind === 'image') {
        return {
          mode: 'visual', still: true, duration: 0, offset: 0, fps: null, frames: null,
          src: { url: null, frame: '/__fixture/still-src', size: j.info.size, width: 2560, height: 1440, label: srcLab, playable: false, transcoded: false },
          out: { url: null, frame: '/__fixture/still-out', size: j.out_size, width: 2560, height: 1440, label: lab, playable: true, transcoded: false },
        };
      }
      const dur = j.trim ? (j.trim[1] ?? j.info.duration) - j.trim[0] : j.info.duration;
      return {
        mode: 'visual', still: false, duration: Math.min(dur, 90), offset: j.trim ? j.trim[0] : 0, target: M.settings.video.mode === 'size' ? M.settings.video.target_mb * 1e6 : null, fps: 30, frames: Math.round(Math.min(dur, 90) * 30),
        src: { url: '/__fixture/video', frame: '/__fixture/frame-src', size: j.info.size, width: 1920, height: 1080, label: srcLab, playable: true, transcoded: false },
        out: { url: '/__fixture/video', frame: '/__fixture/frame-out', size: j.out_size, width: 1280, height: 720, label: lab, playable: true, transcoded: false },
      };
    },
    async set_chrome(dark, caption, text) { M.chrome = { dark, caption, text }; log('set_chrome', dark, caption, text); },
  };

  // ── boot: build the scene, then announce the API like pywebview does ────
  (async () => {
    const boot = await (await fetch('/__boot')).json();
    M.defaults = boot.defaults; M.qnames = boot.quality_names; M.tfk = boot.tasks_for_kind;
    M.version = boot.version; M.repo = boot.repo;
    M.settings = structuredClone(boot.defaults);
    for (const k of ['game', 'gif', 'cover', 'shot', 'home']) THUMB[k] = paint(k);
    await buildScene();
    if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
    window.pywebview = { api };
    window.dispatchEvent(new Event('pywebviewready'));
    // Uncaught errors end up in <html data-errs>, which `dev/snap.py --errors` reads back through --dump-dom.
    const errs = [];
    addEventListener('error', (e) => errs.push(`${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`));
    addEventListener('unhandledrejection', (e) => errs.push(`unhandled rejection: ${e.reason && (e.reason.stack || e.reason)}`));
    const flush = () => { document.documentElement.dataset.errs = JSON.stringify([...(window.__errs || []), ...errs]); };
    setInterval(flush, 250);
    flush();
    if (M.sceneOpen) {
      const [fn, id] = M.sceneOpen;
      for (let i = 0; i < 400 && !(window.__ui && window.__ui[fn]); i++) await sleep(50);   // up to 20 s
      await sleep(300);
      if (window.__ui && window.__ui[fn]) window.__ui[fn](id);
      else console.warn(`[mock] the UI doesn't expose window.__ui.${fn}`);
    }
  })();
})();
