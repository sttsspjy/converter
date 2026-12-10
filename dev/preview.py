"""Serve ui/ in an ordinary browser with a fake pywebview API, to design and screenshot the UI without the app.

    .venv\\Scripts\\python dev\\preview.py [--port 4310]
    then open http://127.0.0.1:4310/?scene=queue&theme=dark

Scenes (see dev/mock_api.js): empty, setup, queue (default), ready, running, done, compare, compare-audio,
compare-image, trim, many. Add theme=dark|light to force a theme (the app itself follows Windows).

Plans, summaries and estimates come from the real converter.tasks planners. Compare frames, the A/B audio and the
trim video are generated once with ffmpeg (if it's on PATH) into a temp folder, so they behave like the real thing.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from converter import REPO, __version__, tasks  # noqa: E402
from converter.settings import DEFAULTS  # noqa: E402

UI = ROOT / 'ui'
DEV = ROOT / 'dev'
CACHE = Path(tempfile.gettempdir()) / 'converter-preview'
FFMPEG = shutil.which('ffmpeg')
_guard = threading.Lock()
_locks: dict[str, threading.Lock] = {}   # one per fixture file, so different files generate in parallel

mimetypes.add_type('font/woff2', '.woff2')
mimetypes.add_type('text/javascript', '.js')


def _ff(*args: str) -> bool:
    if not FFMPEG:
        return False
    r = subprocess.run([FFMPEG, '-hide_banner', '-v', 'error', '-y', *args], capture_output=True)
    return r.returncode == 0


def _lock_for(key: str) -> threading.Lock:
    with _guard:
        return _locks.setdefault(key, threading.Lock())


def fixture(name: str, t: float = 0.0) -> Path | None:
    """Generate (once) and return a fixture file. Frames are cached per whole second."""
    CACHE.mkdir(exist_ok=True)
    sec = max(0, int(t))
    key = f'{name}-{sec}' if name in ('frame-src', 'frame-out') else name
    with _lock_for(key):
        if name in ('frame-src', 'frame-out'):
            src = CACHE / f'frame-src-{sec}.png'
            if name == 'frame-out':
                fixture('frame-src', sec)
            elif not src.exists():
                # A slowly zooming Mandelbrot has fine detail everywhere, which is what compression eats first.
                # Each second is rendered on its own at that second's zoom (the filter's own exponential
                # zoom, 2.5 -> 0.4 over 400 s), not by running the zoom up to it.
                scale = 2.5 * (0.4 / 2.5) ** (sec / 400)
                _ff('-f', 'lavfi', '-i', f'mandelbrot=s=1920x1080:start_scale={scale:.6f}:end_scale={scale:.6f}',
                    '-frames:v', '1', str(src))
            if name == 'frame-src':
                return src if src.exists() else None
            out = CACHE / f'frame-out-{sec}.png'
            if not out.exists() and src.exists():
                mid = CACHE / f'frame-out-{sec}.mp4'
                if _ff('-i', str(src), '-vf', 'scale=1280:720', '-c:v', 'libx264', '-crf', '40', '-preset', 'fast',
                       '-pix_fmt', 'yuv420p', str(mid)):
                    _ff('-i', str(mid), '-frames:v', '1', str(out))
            return out if out.exists() else None
        if name == 'still-src':
            p = CACHE / 'still-src.png'
            if not p.exists():
                _ff('-f', 'lavfi', '-i', 'mandelbrot=s=2560x1440:start_scale=0.02:end_pts=1', '-frames:v', '1', str(p))
            return p if p.exists() else None
        if name == 'still-out':
            p = CACHE / 'still-out.webp'
            src = fixture('still-src')
            if not p.exists() and src:
                _ff('-i', str(src), '-c:v', 'libwebp', '-quality', '30', str(p))
            return p if p.exists() else None
        if name in ('audio-src', 'audio-out'):
            flac, opus = CACHE / 'ab.flac', CACHE / 'ab.opus'
            if not flac.exists():
                _ff('-f', 'lavfi', '-i', 'sine=f=220:d=30', '-f', 'lavfi', '-i', 'sine=f=277.2:d=30',
                    '-f', 'lavfi', '-i', 'sine=f=329.6:d=30', '-filter_complex',
                    'amix=inputs=3,volume=0.6,tremolo=f=0.5:d=0.4', '-ar', '96000', '-c:a', 'flac', str(flac))
            if not opus.exists() and flac.exists():
                _ff('-i', str(flac), '-c:a', 'libopus', '-b:a', '128k', str(opus))
            p = flac if name == 'audio-src' else opus
            return p if p.exists() else None
        if name == 'cover':
            p = CACHE / 'cover.jpg'
            if not p.exists():
                _ff('-f', 'lavfi', '-i', 'mandelbrot=s=600x600:start_scale=0.3:end_pts=1', '-frames:v', '1',
                    '-vf', 'hue=h=150:s=0.6', str(p))
            return p if p.exists() else None
        if name == 'video':
            p = CACHE / 'trim.mp4'
            if not p.exists():
                _ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=94', '-c:v', 'libx264', '-preset', 'veryfast',
                    '-crf', '28', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(p))
            return p if p.exists() else None
    return None


def plan(req: dict) -> dict:
    try:
        p = tasks.PLANNERS[req['task']](req['info'], req['settings'], req.get('trim'), req.get('caps') or {})
        return {'summary': p['summary'], 'estimate': p.get('estimate')}
    except tasks.PlanError as e:
        # Same shape as Api.preview(): problem_kind + data let the UI offer the fix (e.g. too_long, need_mb).
        return {**e.data, 'problem': str(e), 'problem_kind': e.kind}
    except Exception as e:  # noqa: BLE001
        return {'problem': f'{type(e).__name__}: {e}', 'problem_kind': None}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, body: bytes, ctype: str, status: int = 200):
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path: Path, headers: dict | None = None):
        if not path or not path.is_file():
            self.send_error(404)
            return
        data = path.read_bytes()
        ctype = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        if path.suffix == '.opus':
            ctype = 'audio/ogg'
        rng = self.headers.get('Range')
        if rng and rng.startswith('bytes='):
            a, _, b = rng[6:].partition('-')
            start = int(a or 0)
            end = min(int(b) if b else len(data) - 1, len(data) - 1)
            chunk = data[start:end + 1]
            self.send_response(206)
            self.send_header('Content-Type', ctype)
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Content-Range', f'bytes {start}-{end}/{len(data)}')
            self.send_header('Content-Length', str(len(chunk)))
            self.end_headers()
            self.wfile.write(chunk)
            return
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlparse(self.path)
        path, q = url.path, parse_qs(url.query)
        if path in ('/', '/index.html'):
            html = (UI / 'index.html').read_text('utf-8')
            tag = '<script src="/dev/mock_api.js"></script>'
            html = html.replace('</head>', f'  {tag}\n</head>', 1)
            self._send(html.encode('utf-8'), 'text/html; charset=utf-8')
            return
        if path == '/__boot':
            body = {'defaults': DEFAULTS, 'quality_names': tasks.QUALITY_NAMES, 'version': __version__, 'repo': REPO,
                    'tasks_for_kind': tasks.TASKS_FOR_KIND}
            self._send(json.dumps(body).encode('utf-8'), 'application/json')
            return
        if path.startswith('/__fixture/'):
            name = path.rsplit('/', 1)[1]
            t = float((q.get('t') or ['0'])[0] or 0)
            # Like the app's frame endpoint: the time of the frame actually shown (fixtures step per second).
            extra = {'X-Frame-Time': str(max(0, int(t))), 'Access-Control-Expose-Headers': 'X-Frame-Time'} \
                if name.startswith('frame-') else None
            self._file(fixture(name, t), extra)
            return
        if path.startswith('/dev/'):
            target = (DEV / path[5:]).resolve()
            base = DEV.resolve()
        else:
            target = (UI / path.lstrip('/')).resolve()
            base = UI.resolve()
        if base not in target.parents and target != base:
            self.send_error(403)
            return
        self._file(target)

    def do_POST(self):
        if self.path != '/__plan':
            self.send_error(404)
            return
        n = int(self.headers.get('Content-Length') or 0)
        reqs = json.loads(self.rfile.read(n).decode('utf-8') or '[]')
        self._send(json.dumps([plan(r) for r in reqs]).encode('utf-8'), 'application/json')


class _Server(ThreadingHTTPServer):
    request_queue_size = 128   # a page load fires many requests at once; the default backlog is 5


def serve(port: int) -> ThreadingHTTPServer:
    httpd = _Server(('127.0.0.1', port), Handler)
    httpd.daemon_threads = True
    return httpd


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--port', type=int, default=4310)
    args = ap.parse_args()
    httpd = serve(args.port)
    print(f'Preview: http://127.0.0.1:{args.port}/?scene=queue  (Ctrl+C to stop)', flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
