"""The job queue: probing, scheduling, running, progress, cancellation."""
from __future__ import annotations

import ctypes
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import tasks
from .settings import DEFAULTS
from .probe import AUDIO_EXTS, IMAGE_EXTS, MEDIA_EXTS, ProbeError, probe, thumbnail
from .tools import IS_WIN, TOOLS, popen_flags

HEAVY = {'video', 'gif'}
LIGHT_SLOTS = max(2, min(8, (os.cpu_count() or 4) // 2))
ART_NAMES = {'cover', 'folder', 'front', 'album', 'albumart', 'albumartsmall', 'artwork'}
ART_EXTS = {'.jpg', '.jpeg', '.png', '.webp'}

_TIME_RE = re.compile(rb'(\d+):(\d\d):(\d\d(?:\.\d+)?)')


class Cancelled(Exception):
    pass


class EncodeError(Exception):
    def __init__(self, msg: str, log: str = ''):
        super().__init__(msg)
        self.log = log


def _natural_key(p: Path):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r'(\d+)', str(p))]


class Job:
    PUBLIC = ('id', 'path', 'name', 'rel_dir', 'kind', 'task', 'tasks', 'info', 'thumb', 'trim',
              'status', 'progress', 'stage', 'eta', 'speed', 'error', 'hint', 'log', 'notes', 'warning',
              'out', 'out_size', 'written', 'summary', 'estimate', 'size', 'started', 'finished', 'rev')

    def __init__(self, path: Path, rel_dir: str):
        self.id = uuid.uuid4().hex[:12]
        self.path = str(path)
        self.name = path.name
        self.rel_dir = rel_dir
        self.kind = None
        self.task = None
        self.tasks: list[str] = []
        self.info = None
        self.thumb = None
        self.trim = None            # (start, end|None) in seconds
        self.status = 'probing'     # probing ready queued running done error cancelled unsupported
        self.progress = 0.0
        self.stage = ''
        self.eta = None
        self.speed = None
        self.error = None           # the raw line ffmpeg & co. printed (or our own plain message)
        self.hint = None            # None or {'text': what happened and what to do, 'action': 'retry_cpu'|'trim'|None}
        self.log = ''
        self.notes: list[str] = []
        self.warning = None
        self.out = None
        self.out_size = None
        self.written = None         # bytes of the output written so far, while running
        self.summary = None
        self.estimate = None        # the running plan's expected output bytes (set when it starts)
        try:
            self.size = path.stat().st_size   # known before probing finishes
        except OSError:
            self.size = None
        self.started = None
        self.finished = None
        self.rev = 0
        # private
        self.settings = None
        self.output = None
        self.general = None
        self.proc: subprocess.Popen | None = None
        self.cancel_flag = False
        self.remove_when_done = False   # removed from the list while running

    def public(self) -> dict:
        return {k: getattr(self, k) for k in self.PUBLIC}


class JobContext:
    """What a task executor gets to work with."""

    def __init__(self, queue: 'Queue', job: Job, plan: dict, out: str, tmp: Path):
        self.q, self.job, self.plan = queue, job, plan
        self.src, self.out, self.tmp = job.path, out, tmp
        self.info, self.settings, self.trim = job.info, job.settings, job.trim
        self.duration = tasks.effective_duration(job.info, job.trim)

    # status
    def stage(self, text: str):
        self.q.update(self.job, stage=text)

    def progress(self, p: float):
        job = self.job
        p = max(job.progress, min(1.0, p))
        eta = None
        if job.started and p > 0.02:
            elapsed = time.time() - job.started
            eta = elapsed * (1 - p) / p
        self.q.update(job, progress=p, eta=eta)

    def note(self, text: str):
        """Record a retry; progress restarts for the new attempt."""
        self.q.update(self.job, notes=self.job.notes + [text], progress=0.0, eta=None)

    def warn(self, text: str):
        self.q.update(self.job, warning=text)

    # processes
    def ffmpeg(self, args, span=(0, 1), cwd=None, progress=True):
        full = [TOOLS.ffmpeg, '-hide_banner', '-nostdin', '-y', '-loglevel', 'error']
        if progress:
            full += ['-progress', 'pipe:1', '-nostats']
        self._run(full + list(args), span, cwd, 'ffmpeg' if progress else None)

    def tool(self, args, span=(0, 1), cwd=None, duration=None):
        self._run(list(args), span, cwd, 'timecode' if duration else None, duration)

    def _run(self, args, span, cwd, parser, duration=None):
        job = self.job
        if job.cancel_flag:
            raise Cancelled()
        env = dict(os.environ, SVT_LOG='1')
        # Always run inside the job's temp dir: 2-pass encoders drop their stats
        # files in the working directory.
        proc = subprocess.Popen(
            args, cwd=cwd or str(self.tmp), env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=popen_flags(job.general.get('low_priority', True)),
        )
        job.proc = proc
        if job.cancel_flag:
            # cancel() ran between Popen and the line above, saw no process to kill,
            # and would otherwise wait for this whole encode to finish.
            try:
                proc.kill()
            except OSError:
                pass
        err_tail: deque[str] = deque(maxlen=40)
        a, b = span
        dur = duration or self.duration
        # Live output size, only for runs that write the real output (not analysis passes to
        # null, intermediate files, or gifsicle's temp copy).
        track = self.out in args
        last_stat = 0.0

        def drain(stream, sink=None):
            for line in iter(stream.readline, b''):
                if sink is not None:
                    sink.append(line.decode('utf-8', 'replace').rstrip())

        if parser == 'ffmpeg':
            t = threading.Thread(target=drain, args=(proc.stderr, err_tail), daemon=True)
            t.start()
            for raw in iter(proc.stdout.readline, b''):
                key, _, val = raw.decode('ascii', 'ignore').strip().partition('=')
                if key == 'out_time_us' and dur > 0 and val.lstrip('-').isdigit():
                    self.progress(a + (b - a) * min(1.0, int(val) / 1e6 / dur))
                elif key == 'total_size' and track and val.isdigit():
                    if dur > 0:
                        job.written = int(val)      # the out_time_us line right after bumps rev
                    else:                           # no duration, so no progress lines to carry it
                        self.q.update(job, written=int(val))
                elif key == 'speed' and val.endswith('x'):
                    try:
                        job.speed = float(val[:-1])
                    except ValueError:
                        pass
            t.join(timeout=5)
        elif parser == 'timecode':
            # opusenc redraws one status line with \r and prints its position.
            t = threading.Thread(target=drain, args=(proc.stdout,), daemon=True)
            t.start()
            buf = b''
            while True:
                chunk = proc.stderr.read1(4096) if hasattr(proc.stderr, 'read1') else proc.stderr.read(4096)
                if not chunk:
                    break
                buf = (buf + chunk)[-4096:]
                m = None
                for m in _TIME_RE.finditer(chunk):
                    pass
                if m and dur > 0:
                    secs = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                    self.progress(a + (b - a) * min(1.0, secs / dur))
                if track and time.time() - last_stat >= 0.5:
                    last_stat = time.time()
                    try:
                        size = os.path.getsize(self.out)
                    except OSError:
                        size = None
                    if size is not None and size != job.written:
                        self.q.update(job, written=size)
            for line in re.split(rb'[\r\n]+', buf):
                if line.strip():
                    err_tail.append(line.decode('utf-8', 'replace').strip())
            t.join(timeout=5)
        else:
            out_t = threading.Thread(target=drain, args=(proc.stdout,), daemon=True)
            out_t.start()
            drain(proc.stderr, err_tail)
            out_t.join(timeout=5)

        rc = proc.wait()
        for stream in (proc.stdout, proc.stderr):
            try:
                stream.close()
            except OSError:
                pass
        job.proc = None
        if job.cancel_flag:
            raise Cancelled()
        if rc != 0:
            lines = [l for l in err_tail if l and not l.startswith('Svt[info]')]
            log = '\n'.join(lines)
            msg = _pick_error(lines) or f'{Path(args[0]).stem} exited with code {rc}'
            raise EncodeError(msg, log)
        self.progress(b)


NVENC_HINTS = ('openencodesessionex', 'no capable devices', 'nvcuda.dll', 'nvenc api version',
               'nvencodeapi', 'cuda_error', 'cuinit', 'no nvenc capable')


GPU_BUSY = 'The GPU encoder is busy or unavailable, maybe another app like OBS is using it.'


def classify_failure(text: str, *, src: str = '', out=None, gpu: bool = False, can_trim: bool = False) -> dict | None:
    """A hint for a failed run from the error line and stderr tail: what happened in plain
    words, and the one action that fixes it if there is one. None when we don't know."""
    low = (text or '').lower()
    out = Path(out) if out else None
    if gpu and (any(h in low for h in NVENC_HINTS) or ('nvenc' in low and 'out of memory' in low)):
        return {'text': GPU_BUSY, 'action': 'retry_cpu'}
    if 'no space left' in low or 'not enough space on the disk' in low or 'disk is full' in low:
        drive = out.anchor if out else 'the drive'
        return {'text': f'The disk is full. Free some space on {drive} or pick another output folder.',
                'action': None}
    if src and not Path(src).exists():
        return {'text': 'The original file is gone: it was moved or deleted after it was added.', 'action': None}
    if out and ('permission denied' in low or 'access is denied' in low) and str(out.parent).lower() in low:
        return {'text': f'Windows didn’t allow writing to {out.parent}. Pick another output folder.',
                'action': None}
    if any(k in low for k in CORRUPT_HINTS):
        if can_trim:
            return {'text': 'Part of the original file is damaged, so ffmpeg couldn’t read all of it. '
                            'If the damage is near the end, trim it off and try again.', 'action': 'trim'}
        return {'text': 'The original file looks damaged, so ffmpeg couldn’t read all of it.', 'action': None}
    return None


CORRUPT_HINTS = ('invalid data found when processing input', 'error while decoding', 'moov atom not found',
                 'corrupt', 'invalid nal unit', 'partial file', 'truncat')


def os_error_hint(e: OSError, src: str, out: Path | None) -> dict | None:
    """A hint for file errors around the output (locked, read-only, disk full, drive gone)."""
    winerr = getattr(e, 'winerror', None)

    def hint(text):
        return {'text': text, 'action': None}
    if src and not Path(src).exists():
        return hint('The original file is gone: it was moved or deleted after it was added.')
    if winerr == 112 or e.errno == 28:
        drive = Path(out).anchor if out else 'the drive'
        return hint(f'The disk is full. Free some space on {drive} or pick another output folder.')
    folder = Path(out).parent if out else None
    # Only blame the output when the error names a file there: a missing ffmpeg.exe is also
    # a FileNotFoundError, and "output folder isn't available" would send people the wrong way.
    about_out = folder is not None and any(
        f and str(Path(f)).lower().startswith(str(folder).lower()) for f in (e.filename, e.filename2))
    if about_out:
        if winerr in (32, 33):
            return hint(f'Couldn’t write {Path(out).name}: another program has it open. Close it and try again.')
        if isinstance(e, PermissionError):
            return hint(f'Windows didn’t allow writing to {folder}. Pick another output folder.')
        if isinstance(e, FileNotFoundError) or winerr in (3, 21, 53, 67):
            return hint(f'The output folder {folder} isn’t available. Is the drive connected?')
    return None


def _pick_error(lines: list[str]) -> str | None:
    keys = ('error', 'invalid', 'failed', 'unable', 'not supported', 'no such', 'cannot', 'unsupported')
    hits = [l for l in lines if any(k in l.lower() for k in keys)]
    pick = hits[-1] if hits else (lines[-1] if lines else None)
    if pick:
        pick = re.sub(r'^\[[^\]]+ @ [0-9a-fx]+\]\s*', '', pick)
    return pick


class Queue:
    def __init__(self, settings, on_change=None, on_idle=None, thumbs=True):
        self.settings = settings
        self.on_change = on_change or (lambda: None)
        self.on_idle = on_idle or (lambda: None)
        self.thumbs = thumbs           # nobody looks at them on the command line
        self.jobs: dict[str, Job] = {}
        self.lock = threading.RLock()
        self.cv = threading.Condition(self.lock)
        self.rev = 0
        self.reserved: set[str] = set()
        self.prober = ThreadPoolExecutor(max_workers=4, thread_name_prefix='probe')
        self.running: dict[str, threading.Thread] = {}
        self.had_work = False
        self.batch: set[str] = set()   # jobs started since the queue was last idle
        threading.Thread(target=self._dispatch, daemon=True, name='dispatch').start()

    # ── state ──
    def update(self, job: Job, **kw):
        with self.lock:
            for k, v in kw.items():
                setattr(job, k, v)
            self.rev += 1
            job.rev = self.rev

    def snapshot(self, since: int = 0) -> dict:
        with self.lock:
            return {
                'rev': self.rev,
                'ids': list(self.jobs),
                'jobs': [j.public() for j in self.jobs.values() if j.rev > since],
            }

    def get(self, job_id: str) -> Job | None:
        return self.jobs.get(job_id)

    # ── adding ──
    def add_paths(self, paths: list[str]) -> dict:
        found: list[tuple[Path, str]] = []
        skipped = 0
        for raw in paths:
            p = Path(os.path.abspath(raw))   # encoders run with cwd = the job's temp dir
            if p.is_dir():
                files = sorted((f for f in p.rglob('*') if f.is_file()), key=_natural_key)
                # Images that sit next to audio tracks are album art, not work.
                audio_dirs = {f.parent for f in files if f.suffix.lower() in AUDIO_EXTS}
                for f in files:
                    ext = f.suffix.lower()
                    if ext in IMAGE_EXTS and f.parent in audio_dirs:
                        skipped += 1
                    elif ext in MEDIA_EXTS and not f.name.startswith('.') and '.part.' not in f.name:
                        found.append((f, str(f.parent.relative_to(p.parent))))
                    else:
                        skipped += 1
            elif p.is_file():
                found.append((p, ''))
        added = 0
        with self.lock:
            existing = {j.path.lower() for j in self.jobs.values() if j.status not in ('done',)}
            new_jobs = []
            for f, rel in found:
                if str(f).lower() in existing:
                    skipped += 1
                    continue
                job = Job(f, rel)
                self.jobs[job.id] = job
                self.update(job)
                new_jobs.append(job)
                existing.add(str(f).lower())
                added += 1
        for job in new_jobs:
            self.prober.submit(self._probe, job)
        self.on_change()
        return {'added': added, 'skipped': skipped}

    def _probe(self, job: Job):
        try:
            info = probe(job.path)
            kind = info['kind']
            self.update(job, info=info, kind=kind, tasks=tasks.TASKS_FOR_KIND[kind],
                        task=tasks.TASKS_FOR_KIND[kind][0], status='ready')
            thumb = thumbnail(job.path, info) if self.thumbs else None
            if thumb:
                self.update(job, thumb=thumb)
        except ProbeError as e:
            self.update(job, status='unsupported', error=str(e))
        except subprocess.TimeoutExpired:
            self.update(job, status='unsupported',
                        error='ffprobe took over a minute to read this file. Is the drive asleep or very slow?')
        except Exception as e:  # noqa: BLE001
            self.update(job, status='unsupported', error=f'Could not read file: {e}')
        self.on_change()

    # ── editing ──
    def set_task(self, job_id: str, task: str):
        job = self.jobs.get(job_id)
        if job and task in job.tasks and job.status in ('ready', 'done', 'error', 'cancelled'):
            self.update(job, task=task, status='ready', progress=0.0, error=None, hint=None, warning=None, notes=[])

    def set_trim(self, job_id: str, start, end):
        job = self.jobs.get(job_id)
        if not job or job.status in ('queued', 'running'):
            return
        dur = (job.info or {}).get('duration') or 0
        start = max(0.0, float(start or 0))
        end = float(end) if end not in (None, '') else None
        if dur and start >= dur - 0.05:
            return                       # would leave nothing to convert
        if end is not None and end <= start + 0.05:
            return                       # empty or reversed range
        if end is not None and (end >= dur - 0.05):
            end = None
        trim = None if (start < 0.05 and end is None) else (round(start, 3), None if end is None else round(end, 3))
        self.update(job, trim=trim)

    def remove(self, ids: list[str]):
        self.cancel(ids)
        with self.lock:
            for i in ids:
                job = self.jobs.get(i)
                if not job:
                    continue
                if job.status == 'running':
                    job.remove_when_done = True   # leaves the list as soon as it has stopped
                else:
                    del self.jobs[i]
            self.rev += 1

    def reorder(self, ids: list[str]):
        """New queue order: the listed ids first, everything else after them in its old order.
        The dispatcher starts queued jobs in this order; running jobs carry on."""
        with self.lock:
            first: list[str] = []
            for i in ids or []:
                if isinstance(i, str) and i in self.jobs and i not in first:
                    first.append(i)
            chosen = set(first)
            order = first + [i for i in self.jobs if i not in chosen]
            # A new dict instead of re-inserting, so unlocked readers never see it half-built.
            self.jobs = {i: self.jobs[i] for i in order}
            self.rev += 1

    def clear(self, which: str):
        with self.lock:
            for i, job in list(self.jobs.items()):
                if which == 'finished' and job.status == 'done':
                    del self.jobs[i]
                elif which == 'all' and job.status not in ('running', 'queued'):
                    del self.jobs[i]
            self.rev += 1

    # ── running ──
    def start(self, ids: list[str] | None = None, overrides: dict | None = None) -> int:
        """Queue ready jobs (or the given ones, whatever state they're in). `overrides` changes
        task settings for this run only, e.g. {'encoder': 'cpu'} for "Retry on CPU"."""
        s = self.settings.get()
        n = 0
        with self.lock:
            if not any(j.status in ('queued', 'running') for j in self.jobs.values()):
                self.batch = set()
            for job in self.jobs.values():
                startable = job.status == 'ready' if ids is None else \
                    (job.id in ids and job.status in ('ready', 'error', 'cancelled', 'done'))
                if not startable or not job.task:
                    continue
                job.settings = task_settings(s[job.task], job.task, overrides)
                job.output = s['output']
                job.general = s['general']
                job.cancel_flag = False
                self.update(job, status='queued', progress=0.0, stage='Waiting', eta=None, error=None, hint=None,
                            log='', warning=None, notes=[], out=None, out_size=None, written=None,
                            estimate=None)
                self.batch.add(job.id)
                n += 1
            self.cv.notify_all()
        return n

    def cancel(self, ids: list[str] | None = None):
        with self.lock:
            for job in self.jobs.values():
                if ids is not None and job.id not in ids:
                    continue
                if job.status == 'queued':
                    self.update(job, status='ready', stage='', progress=0.0)
                elif job.status == 'running':
                    job.cancel_flag = True
                    proc = job.proc
                    if proc and proc.poll() is None:
                        try:
                            proc.kill()
                        except OSError:
                            pass

    def busy(self) -> bool:
        with self.lock:
            return any(j.status in ('queued', 'running') for j in self.jobs.values())

    def overall(self) -> tuple[int, int, float]:
        """(active jobs, jobs in this batch, progress of the batch 0..1).

        The batch is every job started since the queue was last idle; finished ones count as
        complete, so the fraction only moves forward as jobs finish (the mean over active jobs
        alone jumped backwards whenever a job finished)."""
        with self.lock:
            active = [j for j in self.jobs.values() if j.status in ('queued', 'running')]
            if not active:
                return 0, 0, 0.0
            batch = [self.jobs[i] for i in self.batch if i in self.jobs] or active
            done = sum(j.progress if j.status in ('queued', 'running') else 1.0 for j in batch)
            return len(active), len(batch), done / len(batch)

    def batch_failed(self) -> bool:
        """Did any job of the current (or just finished) batch end in an error?"""
        with self.lock:
            return any(self.jobs[i].status == 'error' for i in self.batch if i in self.jobs)

    def _dispatch(self):
        keep_awake = False
        while True:
            with self.cv:
                self.cv.wait(timeout=1.0)
                heavy_running = sum(1 for j in self.jobs.values() if j.status == 'running' and j.task in HEAVY)
                light_running = sum(1 for j in self.jobs.values() if j.status == 'running' and j.task not in HEAVY)
                for job in self.jobs.values():
                    if job.status != 'queued':
                        continue
                    if job.task in HEAVY:
                        if heavy_running >= 1:
                            continue
                        heavy_running += 1
                    else:
                        if light_running >= LIGHT_SLOTS:
                            continue
                        light_running += 1
                    self.update(job, status='running', started=time.time(), stage='Starting')
                    threading.Thread(target=self._run, args=(job,), daemon=True).start()
                active = any(j.status in ('queued', 'running') for j in self.jobs.values())
            if active:
                self.had_work = True
            want_awake = active and self.settings.section('general').get('keep_awake', True)
            if IS_WIN and want_awake != keep_awake:
                ES_CONTINUOUS, ES_SYSTEM_REQUIRED = 0x80000000, 0x00000001
                ctypes.windll.kernel32.SetThreadExecutionState(
                    ES_CONTINUOUS | (ES_SYSTEM_REQUIRED if want_awake else 0))
                keep_awake = want_awake
            if not active and self.had_work:
                self.had_work = False
                try:
                    self.on_idle()
                except Exception:
                    pass

    def _resolve_output(self, job: Job, ext: str) -> Path | None:
        src = Path(job.path)
        o = job.output
        if o['mode'] == 'folder' and o['folder']:
            base = Path(o['folder']) / job.rel_dir
        else:
            base = src.parent
        stem = src.stem

        def name(n: int) -> Path:
            if n == 0:
                return base / (stem + ext)
            return base / (f'{stem} (compressed){ext}' if n == 1 else f'{stem} (compressed {n}){ext}')

        def is_src(p: Path) -> bool:
            try:
                return p.resolve() == src.resolve()
            except OSError:
                return False

        # The natural name: the source's own name, or "(compressed)" when that would be the
        # source itself. The conflict setting applies to that name (it used to be skipped for
        # same-extension outputs beside the source, so "skip" and "overwrite" made copies).
        n = 1 if is_src(name(0)) else 0
        cand = name(n)
        conflict = o.get('conflict', 'rename')
        if cand.exists() and str(cand).lower() not in self.reserved:
            if conflict == 'skip':
                return None
            if conflict == 'overwrite':
                return cand
        while cand.exists() or str(cand).lower() in self.reserved or is_src(cand):
            n += 1
            cand = name(n)
        return cand

    def _run(self, job: Job):
        tmp = Path(tempfile.mkdtemp(prefix='converter-'))
        part: Path | None = None
        final: Path | None = None
        plan: dict = {}
        try:
            if not Path(job.path).is_file():
                raise tasks.PlanError('The original file is gone: it was moved or deleted after it was added')
            caps = TOOLS.caps()
            plan = tasks.PLANNERS[job.task](job.info, job.settings, job.trim, caps)
            self.update(job, summary=plan['summary'], estimate=plan.get('estimate'))
            ext = tasks.output_ext(job.task, job.settings, job.info, job.path)
            with self.lock:
                final = self._resolve_output(job, ext)
                if final is None:
                    self.update(job, status='done', stage='Skipped (already exists)', progress=1.0,
                                finished=time.time(), out=None)
                    return
                self.reserved.add(str(final).lower())
            final.parent.mkdir(parents=True, exist_ok=True)
            part = final.with_name(f'{final.stem}.part{final.suffix}')
            ctx = JobContext(self, job, plan, str(part), tmp)
            tasks.EXECUTORS[job.task](ctx)
            os.replace(part, final)
            part = None
            if job.task == 'audio' and job.rel_dir and job.output['mode'] == 'folder' and job.output.get('copy_art'):
                _copy_album_art(Path(job.path).parent, final.parent)
            self.update(job, status='done', progress=1.0, stage='Done', eta=None,
                        out=str(final), out_size=final.stat().st_size, finished=time.time())
        except Cancelled:
            self.update(job, status='cancelled', stage='Cancelled', eta=None, finished=time.time())
        except tasks.PlanError as e:
            if e.kind == 'too_long':
                hint = {'text': f'Trim it, or allow at least {e.data.get("need_mb")} MB.', 'action': 'trim'}
            else:
                hint = classify_failure('', src=job.path)    # the source vanished before the start
            self.update(job, status='error', error=str(e), hint=hint, eta=None, finished=time.time())
        except EncodeError as e:
            can_trim = job.kind == 'video' and job.task in ('video', 'gif', 'audio')
            hint = classify_failure(f'{e}\n{e.log}', src=job.path, out=final, can_trim=can_trim,
                                    gpu=job.task == 'video' and plan.get('encoder') == 'gpu')
            self.update(job, status='error', error=str(e), hint=hint, log=e.log, eta=None, finished=time.time())
        except OSError as e:
            self.update(job, status='error', error=f'{type(e).__name__}: {e}', hint=os_error_hint(e, job.path, final),
                        eta=None, finished=time.time())
        except Exception as e:  # noqa: BLE001
            self.update(job, status='error', error=f'{type(e).__name__}: {e}', eta=None, finished=time.time())
        finally:
            job.proc = None
            if part is not None:
                for _ in range(10):   # the killed process may hold the file a moment
                    try:
                        part.unlink(missing_ok=True)
                        break
                    except PermissionError:
                        time.sleep(0.2)
            shutil.rmtree(tmp, ignore_errors=True)
            with self.cv:
                if final is not None:
                    self.reserved.discard(str(final).lower())
                if job.remove_when_done and self.jobs.get(job.id) is job:
                    del self.jobs[job.id]
                    self.rev += 1
                self.cv.notify_all()
            self.on_change()

    def kill_all(self):
        with self.lock:
            for job in self.jobs.values():
                if job.status == 'queued':
                    job.status = 'ready'
            self.cancel([j.id for j in self.jobs.values() if j.status == 'running'])


def _same_kind(value, default) -> bool:
    if isinstance(default, bool):
        return isinstance(value, bool)
    if isinstance(default, (int, float)):
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    return isinstance(value, type(default))


def task_settings(base: dict, task: str, overrides: dict | None) -> dict:
    """A task's settings with per-run overrides merged in; keys the task doesn't have, or
    values of the wrong type, are ignored."""
    merged = dict(base)
    if isinstance(overrides, dict):
        defaults = DEFAULTS.get(task, {})
        for k, v in overrides.items():
            if k in defaults and _same_kind(v, defaults[k]):
                merged[k] = v
    return merged


def _copy_album_art(src_dir: Path, dst_dir: Path):
    if src_dir.resolve() == dst_dir.resolve():
        return
    try:
        for f in src_dir.iterdir():
            if f.is_file() and f.suffix.lower() in ART_EXTS and f.stem.lower() in ART_NAMES:
                dst = dst_dir / f.name
                if not dst.exists():
                    shutil.copy2(f, dst)
    except OSError:
        pass
