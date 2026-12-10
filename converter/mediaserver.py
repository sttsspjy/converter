"""A tiny localhost file server with Range support, so <video>/<audio> can play a job's
source or output (trim preview, compare A/B) and <img> can show compare frames, without
copying anything anywhere.

Routes (all behind a random per-run token):
  /media/<token>/<id>                 the job's source
  /media/<token>/<id>/out             its finished output
  /media/<token>/<id>/src.flac        a decoded FLAC of the source (for A/B of formats
  /media/<token>/<id>/out.flac        WebView2 can't play), and of the output
  /frame/<token>/<id>/<side>/<ver>?t=<seconds>[&h=<px>]   a compare frame (PNG/JPEG); h: a small one
Only paths the backend resolves from a job id are ever served.
"""
from __future__ import annotations

import mimetypes
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

TYPES = {'.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mp4': 'video/mp4', '.m4v': 'video/mp4',
         '.mov': 'video/mp4', '.gif': 'image/gif', '.webp': 'image/webp', '.png': 'image/png',
         '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.avif': 'image/avif', '.bmp': 'image/bmp',
         '.flac': 'audio/flac', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
         '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.aac': 'audio/aac'}
MEDIA_WHICH = ('out', 'src.flac', 'out.flac')


class MediaServer:
    def __init__(self, backend):
        """backend.media_path(job_id, which) -> path | None   (which: src, out, src.flac, out.flac)
        backend.frame(job_id, side, t, h) -> (bytes, mime, headers) | None
        A plain function is accepted too: resolve(job_id) -> source path."""
        if callable(backend) and not hasattr(backend, 'media_path'):
            resolve = backend

            class _Plain:
                def media_path(self, job_id, which):
                    return resolve(job_id) if which == 'src' else None

                def frame(self, *a):
                    return None
            backend = _Plain()
        self.backend = backend
        self.token = secrets.token_urlsafe(16)
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _common_headers(self):
                # The page is a file:// URL: let it fetch() frames and use them in a canvas.
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Access-Control-Expose-Headers', 'X-Frame-Time, Content-Range, Content-Length')

            def do_GET(self):
                path, _, query = self.path.partition('?')
                parts = path.strip('/').split('/')
                if len(parts) < 3 or parts[1] != server.token:
                    self.send_error(404)
                    return
                try:
                    if parts[0] == 'media' and len(parts) in (3, 4):
                        which = parts[3] if len(parts) == 4 else 'src'
                        if which not in ('src',) + MEDIA_WHICH:
                            self.send_error(404)
                            return
                        self._file(server.backend.media_path(parts[2], which))
                    elif parts[0] == 'frame' and len(parts) == 5 and parts[3] in ('src', 'out'):
                        q = parse_qs(query)
                        try:
                            t = float(q.get('t', ['0'])[0])
                        except ValueError:
                            t = 0.0
                        try:
                            h = int(q['h'][0]) if 'h' in q else None
                        except ValueError:
                            h = None
                        self._frame(server.backend.frame(parts[2], parts[3], t, h))
                    else:
                        self.send_error(404)
                except (ConnectionError, OSError):
                    pass

            def _frame(self, res):
                if not res:
                    self.send_error(404)
                    return
                data, mime, extra = res
                self.send_response(200)
                self.send_header('Content-Type', mime)
                self.send_header('Content-Length', str(len(data)))
                # The URL carries the output's version, so a frame never changes under it.
                self.send_header('Cache-Control', 'private, max-age=86400')
                for k, v in (extra or {}).items():
                    self.send_header(k, v)
                self._common_headers()
                self.end_headers()
                self.wfile.write(data)

            def _file(self, path):
                if not path or not Path(path).is_file():
                    self.send_error(404)
                    return
                p = Path(path)
                size = p.stat().st_size
                ctype = TYPES.get(p.suffix.lower()) or mimetypes.guess_type(p.name)[0] or 'application/octet-stream'
                start, end = 0, size - 1
                rng = self.headers.get('Range')
                status = 200
                if rng and rng.startswith('bytes='):
                    a, _, b = rng[6:].split(',')[0].partition('-')
                    try:
                        # Parse both ends before using either: "bytes=10-x" is ignored whole
                        # (a full 200), not half-applied as a 200 that starts at byte 10.
                        if a:
                            s, e = int(a), (int(b) if b else size - 1)
                        else:
                            s, e = max(0, size - int(b)), size - 1
                        start, end, status = s, min(e, size - 1), 206
                    except ValueError:
                        pass
                    if status == 206 and start > end:
                        self.send_response(416)
                        self.send_header('Content-Range', f'bytes */{size}')
                        self.end_headers()
                        return
                length = end - start + 1
                self.send_response(status)
                self.send_header('Content-Type', ctype)
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(length))
                if status == 206:
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                self.send_header('Cache-Control', 'no-store')
                self._common_headers()
                self.end_headers()
                with open(p, 'rb') as f:
                    f.seek(start)
                    left = length
                    while left > 0:
                        chunk = f.read(min(1 << 20, left))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        left -= len(chunk)

        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True, name='media').start()

    def url(self, job_id: str) -> str:
        return self.media_url(job_id)

    def media_url(self, job_id: str, which: str = 'src') -> str:
        base = f'http://127.0.0.1:{self.port}/media/{self.token}/{job_id}'
        return base if which == 'src' else f'{base}/{which}'

    def frame_url(self, job_id: str, side: str, ver: str) -> str:
        return f'http://127.0.0.1:{self.port}/frame/{self.token}/{job_id}/{side}/{ver}'

    def close(self):
        try:
            self.httpd.shutdown()
            self.httpd.server_close()
        except Exception:
            pass
