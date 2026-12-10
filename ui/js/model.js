/* The model: what the main window knows (settings, tools, jobs, plans) and the words it uses for them.
   app.js writes it from init() and polls; queue.js, panel.js, bar.js and empty.js read it. */
'use strict';
(() => {
  const S = {
    api: null,
    settings: null, defaults: null, qnames: [], version: '', repo: '',
    caps: {}, missing: [], sources: {}, toolsRev: 0,
    fetch: { active: null, done: 0, total: 0, error: null, failed: null, queue: [] },
    fetchAsked: [],          // what the last fetch_tools() call asked for, for combined progress
    rev: 0, jobs: new Map(), order: [],
    plans: {},               // id → the latest plan from preview(): {summary, estimate} or {problem, problem_kind, …}
    update: null,            // {version, url} once a newer release is known
  };

  const ACTIVE = new Set(['queued', 'running']);
  const TASKS = ['video', 'gif', 'audio', 'image'];
  const TAB_NAME = { video: 'Video', gif: 'GIF', audio: 'Audio', image: 'Image' };
  const TASK_ICON = { video: 'video', gif: 'gif', audio: 'audio', image: 'image' };
  const CODEC = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2', prores: 'ProRes', mjpeg: 'MJPEG' };
  const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth'];

  const job = (id) => S.jobs.get(id);
  const jobs = () => S.order.map((id) => S.jobs.get(id)).filter(Boolean);

  function taskLabel(kind, task) {
    if (task === 'video') return 'Compress video';
    if (task === 'gif') return kind === 'gif' ? 'Compress GIF' : 'Make a GIF';
    if (task === 'audio') return kind === 'audio' ? 'Convert audio' : 'Extract audio';
    if (task === 'image') return 'Convert image';
    return '';
  }

  /** Bytes of the original, when known (the backend only knows it once ffprobe has read the file). */
  const size = (j) => j.info?.size ?? j.size ?? null;

  /** An image's format, named the way people know it. ffprobe says "image2" for JPEG and "png_pipe" for PNG. */
  const IMAGE_FORMAT = { jpg: 'JPEG', jpeg: 'JPEG', jfif: 'JPEG', png: 'PNG', webp: 'WebP', avif: 'AVIF', gif: 'GIF', heic: 'HEIC',
    heif: 'HEIF', jxl: 'JPEG XL', bmp: 'BMP', tif: 'TIFF', tiff: 'TIFF' };
  function imageFormat(j) {
    const ext = String(j.name || j.path || '').split('.').pop().toLowerCase();
    if (IMAGE_FORMAT[ext]) return IMAGE_FORMAT[ext];
    const f = String(j.info?.format || '').replace(/_pipe$/, '');
    return IMAGE_FORMAT[f] || (f && f !== 'image2' ? f.toUpperCase() : '');
  }

  /** The source's specs, set apart by en-spaces in the UI: "H.264 10-bit HDR", "1920×1080", "60 fps". */
  function specParts(j) {
    const i = j.info;
    if (!i) return [];
    const out = [];
    const codec = (c) => CODEC[c] || (c || '').toUpperCase();
    if (j.kind === 'video') {
      out.push(codec(i.vcodec) + (i.bit_depth >= 10 ? ` ${i.bit_depth}-bit` : '') + (i.hdr ? ' HDR' : ''));
      if (i.width) out.push(`${i.width}×${i.height}`);
      if (i.fps) out.push(`${Math.round(i.fps * 100) / 100} fps`);
      if (i.audio_tracks > 1) out.push(`${i.audio_tracks} audio tracks`);
    } else if (j.kind === 'gif') {
      if (i.width) out.push(`${i.width}×${i.height}`);
      if (i.fps) out.push(`${Math.round(i.fps)} fps`);
      if (i.frames) out.push(`${i.frames} frames`);
    } else if (j.kind === 'audio') {
      out.push(codec(i.acodec));
      const bits = i.audio_bits ? `${i.audio_bits}-bit ` : '';
      if (i.sample_rate) out.push(`${bits}${+(i.sample_rate / 1000).toFixed(1)} kHz`);
      else if (i.abitrate) out.push(`${Math.round(i.abitrate / 1000)} kbps`);
      if (i.duration) out.push(U.dur(i.duration));
      const t = i.tags || {};
      if (t.artist || t.title) out.push([t.artist, t.title].filter(Boolean).join(' – '));
    } else if (j.kind === 'image') {
      out.push(imageFormat(j));
      if (i.width) out.push(`${i.width}×${i.height}`);
    }
    return out.filter(Boolean);
  }

  /** Plan summaries are phrases joined with commas; an old-style "A · B" summary is rewritten. */
  const phrase = (s) => String(s || '').replace(/\s*·\s*/g, ', ');

  const plan = (j) => S.plans[j.id] || {};
  const summary = (j) => phrase(j.summary || plan(j).summary);
  /** A run's own estimate (from the plan it started with) wins over the preview for the current settings. */
  const estimate = (j) => (['queued', 'ready'].includes(j.status) ? plan(j).estimate : j.estimate || plan(j).estimate) || null;
  const problem = (j) => (j.status === 'ready' && plan(j).problem) ? plan(j) : null;

  const canTrim = (j) => j.kind === 'video' && ['video', 'gif', 'audio'].includes(j.task) && !!j.info?.duration;
  const canMove = (j) => j.status === 'ready' || j.status === 'queued';
  const canCompare = (j) => j.status === 'done' && !!j.out;
  const fileName = (p) => String(p || '').split(/[\\/]/).pop();
  const skipped = (j) => j.status === 'done' && !j.out;
  const ratio = (j) => (j.out_size != null && size(j)) ? j.out_size / size(j) : null;
  const relDir = (j) => (j.rel_dir || '').replace(/\\/g, '/');

  /** "0:42–1:58" for a trimmed job, or ''. */
  function trimText(j) {
    if (!j.trim) return '';
    const end = j.trim[1] ?? j.info?.duration;
    return `${U.dur(j.trim[0])}–${U.dur(end)}`;
  }

  /** "second try, smaller" while a size-targeted job re-encodes; '' on the first attempt. */
  function retryText(j) {
    const n = (j.notes || []).length;
    if (!n) return '';
    return `${ORDINAL[n] || `try ${n + 1}`}${ORDINAL[n] ? ' try' : ''}, smaller`;
  }

  /** The running stage without the backend's "(retry 1)" / "(smaller, try 2)" suffix. */
  const stageText = (j) => String(j.stage || '').replace(/\s*\(.*\)\s*$/, '') || 'Starting';

  /** "RTX 4070 SUPER" from "NVIDIA GeForce RTX 4070 SUPER". */
  const gpuName = () => String(S.caps.gpu_name || '').replace(/^(NVIDIA\s+)?(GeForce\s+)?/i, '').trim();

  /** Signed percent change, rounded: -92 for a file that lost 92 %. */
  const delta = (j) => { const r = ratio(j); return r == null ? null : Math.round((r - 1) * 100); };

  /** Counts that drive the strip, the bar and the tabs. */
  function tally() {
    const all = jobs();
    const t = { all, ready: [], queued: [], running: [], done: [], active: [], startable: [], live: 0, bytes: 0, saved: 0, converted: 0 };
    for (const j of all) {
      if (j.status !== 'unsupported') { t.live++; t.bytes += size(j) || 0; }
      if (j.status === 'ready') { t.ready.push(j); if (!problem(j) && j.task && j.info) t.startable.push(j); }
      if (j.status === 'queued') t.queued.push(j);
      if (j.status === 'running') t.running.push(j);
      if (ACTIVE.has(j.status)) t.active.push(j);
      if (j.status === 'done') {
        t.done.push(j);
        if (j.out_size != null && size(j)) { t.converted++; t.saved += Math.max(0, size(j) - j.out_size); }
      }
    }
    return t;
  }

  /** A number that changes while you watch, as HTML for an element with tabular figures: Mona Sans's tabular zero is
      slashed at text sizes, so each zero is the plain one, set in a box about a tabular figure wide. */
  const digits = (s) => U.esc(s).replace(/0/g, '<i class="z">0</i>');

  /** A backend call made on the user's behalf: a rejection is logged, reported in a toast and resolves to undefined.
      Background calls (poll, preview, tools_info) handle their own failures and retry. */
  async function call(name, ...args) {
    try { return await S.api[name](...args); } catch (e) {
      console.error(`api.${name}`, e);
      window.App?.toast('That didn’t work. Try again.', { icon: 'alert' });
      return undefined;
    }
  }

  window.Model = {
    S, ACTIVE, TASKS, TAB_NAME, TASK_ICON, digits, call,
    job, jobs, taskLabel, size, specParts, phrase, plan, summary, estimate, problem,
    canTrim, canMove, canCompare, fileName, skipped, ratio, relDir, trimText, retryText, stageText, gpuName, delta, tally,
  };
})();
