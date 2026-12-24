"""Converter without its window: converter-cli <files or folders> --to opus

The same queue, settings and tools as the app. What isn't given on the command line is as it is
set in the app, and the original files are never changed. With --json it prints one JSON object
per line, for programs that run it (Dash does):

  {"event": "download", "tool": "ffmpeg", "progress": 0.4}
  {"event": "progress", "done": 1, "total": 3, "progress": 0.52, "eta": 12}
  {"event": "end", "files": [{"src", "out", "status", "size", "out_size", "summary", "error", "warning"}]}

`status` is done, skipped, error or cancelled. Exit code: 0 all done, 1 something failed, 2 wrong
arguments, 3 cancelled.
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from pathlib import Path

from . import __version__, fetch
from .jobs import Job, Queue
from .settings import Settings
from .tools import TOOLS

AUDIO = {'opus': 'opus', 'mp3': 'mp3', 'aac': 'aac', 'm4a': 'aac', 'flac': 'flac'}
IMAGE = {'webp': 'webp', 'avif': 'avif', 'jpg': 'jpg', 'jpeg': 'jpg', 'png': 'png'}
VIDEO = ('mp4', 'mkv')
FORMATS = [*AUDIO, *VIDEO, 'gif', *IMAGE]

QUALITIES = ('best', 'high', 'balanced', 'small', 'smallest')
PERCENT = (95, 90, 82, 70, 55)
KBPS = {'opus': (192, 160, 128, 96, 64), 'mp3': (320, 256, 192, 160, 128), 'aac': (320, 256, 192, 128, 96)}


class Unfit(Exception):
    """This file can't become that, in plain words."""


def choose(kind: str, base: dict, a) -> tuple[str, dict]:
    """The task for a file of this kind, and what to change in its settings (`base`) for it."""
    to = a.to
    if to is None:
        task = kind
    elif to in AUDIO:
        task = 'audio' if kind in ('audio', 'video') else None
    elif to in VIDEO:
        task = {'video': 'video', 'gif': 'gif' if to == 'mp4' else None}.get(kind)
    elif to == 'webp':
        task = {'video': 'gif', 'gif': 'gif', 'image': 'image'}.get(kind)
    elif to == 'gif':
        task = 'gif' if kind in ('video', 'gif') else None
    else:
        task = 'image' if kind == 'image' else None
    what = {'video': 'A video', 'gif': 'A GIF', 'audio': 'A sound file', 'image': 'A picture'}[kind]
    if task is None:
        raise Unfit(f'{what} can’t be turned into {to.upper()}')

    s: dict = {}
    if to is not None:
        if task == 'video':
            s['container'] = to
        else:
            s['format'] = {**AUDIO, **IMAGE}.get(to, to)
    fmt = s.get('format', base[task].get('format'))
    if a.codec:
        if task != 'video':
            raise Unfit('A codec can only be chosen for MP4 and MKV')
        s['codec'] = a.codec
    if a.quality:
        step = QUALITIES.index(a.quality)
        if task == 'video':
            s.update(mode='quality', quality=step)
        elif task == 'audio':
            if fmt in KBPS:
                s[f'{fmt}_kbps'] = KBPS[fmt][step]
        else:
            s['quality'] = PERCENT[step]
            if task == 'gif':
                s['lossy'] = (0, 30, 60, 90, 120)[step]
    if a.kbps:
        if task != 'audio' or fmt not in KBPS:
            raise Unfit('A bitrate can only be given for Opus, MP3 and AAC')
        s[f'{fmt}_kbps'] = a.kbps
    if a.max_mb:
        limit = int(a.max_mb) if a.max_mb == int(a.max_mb) else a.max_mb   # it is shown: "10 MB", not "10.0 MB"
        if task == 'video':
            s.update(mode='size', target_mb=limit)
        elif task == 'gif':
            s.update(limit_on=True, limit_mb=limit)
        else:
            raise Unfit('A size limit in MB only works for videos and GIFs')
    if a.size:
        if task == 'audio':
            raise Unfit('Sound has no size in pixels')
        s['resolution' if task == 'video' else 'max_side'] = a.size
    if (a.start or a.end is not None) and kind == 'image':
        raise Unfit('A picture has no start or end')
    return task, s


def check_trim(start: float, end: float | None, duration: float):
    if duration and start >= duration - 0.05:
        raise Unfit(f'It is only {duration:.0f} seconds long, so nothing is left after the start')
    if end is not None and end <= start + 0.05:
        raise Unfit('The end is not after the start')


def seconds(text: str) -> float:
    """90, 1:30 or 0:01:30.5"""
    try:
        parts = [float(p) for p in text.split(':')]
    except ValueError:
        parts = []
    if not 1 <= len(parts) <= 3 or not all(0 <= p < float('inf') for p in parts):
        raise argparse.ArgumentTypeError(f'{text!r} is not a time like 90 or 1:30')
    total = 0.0
    for p in parts:
        total = total * 60 + p
    return total


def above_zero(kind):
    def read(text: str):
        try:
            n = kind(text)
        except ValueError:
            n = 0
        if not 0 < n < 1_000_000:
            raise argparse.ArgumentTypeError(f'{text!r} is not a number above 0')
        return n
    return read


def arguments() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog='converter-cli', description='Converts video, sound and pictures. Originals are never changed; '
                                'what isn’t given here is as it is set in Converter.')
    p.add_argument('paths', nargs='+', metavar='file', help='files or folders')
    p.add_argument('--to', type=str.lower, choices=FORMATS, help='the new format')
    p.add_argument('--quality', choices=QUALITIES)
    p.add_argument('--max-mb', type=above_zero(float), help='the largest a video or GIF may get')
    p.add_argument('--size', type=above_zero(int), help='in pixels: a video’s short side (1080), a GIF’s or picture’s long side')
    p.add_argument('--kbps', type=above_zero(int), help='the bitrate of Opus, MP3 or AAC')
    p.add_argument('--codec', choices=('h264', 'hevc', 'av1'), help='for MP4 and MKV')
    p.add_argument('--start', type=seconds, default=0.0, help='only from here on (90 or 1:30)')
    p.add_argument('--end', type=seconds, help='only up to here')
    p.add_argument('--out', help='the folder for the new files (otherwise as set in Converter: usually beside the originals)')
    p.add_argument('--json', action='store_true', help='print JSON lines')
    p.add_argument('--stop-on-eof', action='store_true', help='cancel when standard input closes')
    p.add_argument('--version', action='version', version=__version__)
    return p


class Teller:
    """What is printed: JSON lines, or something to read."""

    def __init__(self, as_json: bool):
        self.as_json = as_json
        self.last = None

    def line(self, event: str, **data):
        if self.as_json:
            print(json.dumps({'event': event, **data}, ensure_ascii=False), flush=True)

    def download(self, tool: str, progress: float):
        now = ('download', tool, round(progress, 2))
        if now != self.last:
            self.last = now
            self.line('download', tool=tool, progress=now[2])
            if not self.as_json:
                print(f'\rDownloading {tool}: {progress:.0%}', end='', file=sys.stderr, flush=True)

    def progress(self, done: int, total: int, progress: float, eta: float | None):
        now = ('progress', done, round(progress, 2))
        if now != self.last:
            self.last = now
            self.line('progress', done=done, total=total, progress=now[2], eta=None if eta is None else round(eta))
            if not self.as_json:
                print(f'\r{done} of {total}, {progress:.0%} ', end='', file=sys.stderr, flush=True)

    def end(self, files: list[dict]):
        self.line('end', files=files)
        if self.as_json:
            return
        print(file=sys.stderr)
        for f in files:
            if f['status'] == 'done':
                size = f'{(f["size"] or 0) / 1e6:.1f} MB to {(f["out_size"] or 0) / 1e6:.1f} MB'
                print(f'{f["out"]}  ({size})' + (f'  {f["warning"]}' if f['warning'] else ''))
            else:
                print(f'{f["src"]}: {f["error"] or f["status"]}')


class Cancelled(Exception):
    pass


def get_tools(names: list[str], tell: Teller, stop: threading.Event):
    """Downloads what is missing, as the app does when asked: once, into its own folder."""
    ended = threading.Event()
    fetcher = fetch.Fetcher(on_done=ended.set)
    fetcher.start(names)
    while not ended.wait(0.2):
        if stop.is_set():
            fetcher.cancel()
        now = fetcher.snapshot()
        if now['active'] and now['total']:
            tell.download(now['active'], min(1.0, now['done'] / now['total']))
    if stop.is_set():
        raise Cancelled
    if error := fetcher.snapshot()['error']:
        raise SystemExit(error)


def result(job: Job) -> dict:
    status = {'done': 'done' if job.out else 'skipped', 'cancelled': 'cancelled', 'ready': 'cancelled'}.get(job.status, 'error')
    error = job.error
    if job.hint and job.hint.get('text'):
        error = f'{error}. {job.hint["text"]}' if error else job.hint['text']
    if status == 'skipped':
        error = 'There is a converted one already'
    return {'src': job.path, 'out': job.out, 'status': status, 'size': job.size, 'out_size': job.out_size,
            'summary': job.summary, 'error': error, 'warning': job.warning}


def convert(a, tell: Teller, stop: threading.Event, settings: Settings) -> list[dict]:
    refused = [{'src': p, 'out': None, 'status': 'error', 'size': None, 'out_size': None, 'summary': None,
                'error': 'There is no such file', 'warning': None} for p in a.paths if not Path(p).exists()]
    paths = [p for p in a.paths if Path(p).exists()]
    if not paths:
        return refused
    if not (TOOLS.ffmpeg and TOOLS.ffprobe):
        get_tools(['ffmpeg'], tell, stop)

    if a.out:
        # Only for this run: settings are not saved here.
        settings.data['output'].update(mode='folder', folder=str(Path(a.out).absolute()))
    base = settings.get()
    q = Queue(settings, thumbs=False)
    q.add_paths(paths)
    jobs = list(q.jobs.values())
    while any(j.status == 'probing' for j in jobs):
        if stop.wait(0.02):
            raise Cancelled

    chosen: list[tuple[Job, dict]] = []
    for job in jobs:
        if job.status != 'ready':
            continue
        try:
            task, overrides = choose(job.kind, base, a)
            if a.start or a.end is not None:
                check_trim(a.start, a.end, job.info.get('duration') or 0)
        except Unfit as e:
            q.update(job, status='error', error=str(e))
            continue
        q.set_task(job.id, task)
        q.set_trim(job.id, a.start, a.end)
        chosen.append((job, overrides))

    if chosen:
        opus = any(job.task == 'audio' and o.get('format', base['audio']['format']) == 'opus' for job, o in chosen)
        if opus and not TOOLS.opusenc:
            get_tools(['opusenc'], tell, stop)
        # Trying the graphics card takes a second or two, and only video uses it.
        TOOLS.detect_hw(gpu=any(job.task == 'video' for job, _ in chosen))
        for job, overrides in chosen:
            q.start([job.id], overrides)
    total = len(jobs)
    while q.busy():
        if stop.wait(0.1):
            q.kill_all()
            until = time.time() + 5
            while q.busy() and time.time() < until:   # its half-written files are deleted meanwhile
                time.sleep(0.05)
            break
        with q.lock:
            left = [j for j in jobs if j.status in ('queued', 'running')]
            progress = 1 - sum(1 - j.progress for j in left) / total
            etas = [j.eta for j in left if j.eta is not None]
        tell.progress(total - len(left), total, progress, etas[0] if len(left) == 1 and etas else None)
    return refused + [result(j) for j in jobs]


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8', errors='replace')
    a = arguments().parse_args(argv)
    tell, stop = Teller(a.json), threading.Event()
    if a.stop_on_eof:
        def listen():
            sys.stdin.buffer.read()
            stop.set()
        threading.Thread(target=listen, daemon=True, name='stdin').start()

    # On a thread of its own, so Ctrl+C is heard while it works.
    files: list[dict] = []
    problem: list[str] = []

    def work():
        try:
            files.extend(convert(a, tell, stop, Settings()))
        except Cancelled:
            pass
        except SystemExit as e:
            problem.append(str(e))
        except Exception as e:  # noqa: BLE001
            problem.append(f'{type(e).__name__}: {e}')
    worker = threading.Thread(target=work, name='work')
    worker.start()
    while worker.is_alive():
        try:
            worker.join(0.2)
        except KeyboardInterrupt:
            stop.set()
    if problem:
        tell.line('failed', error=problem[0])
        if not a.json:
            print(problem[0], file=sys.stderr)
        return 1
    if not files and not stop.is_set():
        tell.line('failed', error='There is nothing to convert in there')
        if not a.json:
            print('There is nothing to convert in there', file=sys.stderr)
        return 1
    tell.end(files)
    if stop.is_set():
        return 3
    return 0 if all(f['status'] in ('done', 'skipped') for f in files) else 1
