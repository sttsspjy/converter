"""Screenshot UI scenes in headless Edge through dev/preview.py, without the app.

    .venv\\Scripts\\python dev\\snap.py OUT_DIR [scene[:theme[:WxH]] ...] [--port 4311] [--wait 4000] [--errors]

    dev\\snap.py .overnight\\shots queue:dark queue:light compare:dark trim:light queue:dark:960x640

--errors also loads each scene once more and prints any uncaught JS errors (exit code 2 if there were any).

Defaults: every scene in both themes at 1220x800. Animations are forced to their end state with
prefers-reduced-motion, so captures are stable. Each capture uses a fresh Edge profile (Edge writes nothing
otherwise) and waits for the PNG, which Edge writes after its process exits.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import preview  # noqa: E402

EDGE = r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
SCENES = ['empty', 'setup', 'queue', 'ready', 'running', 'done', 'states', 'compare', 'compare-audio', 'compare-image', 'trim']


def shoot(port: int, out: Path, scene: str, theme: str, size: str, wait_ms: int, extra: str = '') -> Path | None:
    w, h = size.split('x')
    name = f'{scene}-{theme}' + ('' if size == '1220x800' else f'-{size}') + '.png'
    target = (out / name).resolve()
    target.unlink(missing_ok=True)
    profile = Path(tempfile.mkdtemp(prefix='conv-snap-'))
    url = f'http://127.0.0.1:{port}/?scene={scene}&theme={theme}&paused=1{extra}'
    try:
        subprocess.run([EDGE, '--headless=new', '--no-first-run', '--disable-gpu', '--hide-scrollbars',
                        '--force-prefers-reduced-motion', f'--user-data-dir={profile}',
                        f'--window-size={w},{h}', f'--virtual-time-budget={wait_ms}',
                        f'--screenshot={target}', url], timeout=90, capture_output=True)
        for _ in range(60):
            if target.exists() and target.stat().st_size > 0:
                return target
            time.sleep(0.25)
        return None
    finally:
        shutil.rmtree(profile, ignore_errors=True)


def js_errors(port: int, scene: str, theme: str, wait_ms: int, extra: str = '') -> list[str] | None:
    """Uncaught errors the page recorded in <html data-errs> (see dev/mock_api.js). None if unreadable."""
    import html as htmlmod
    import json
    import re
    profile = Path(tempfile.mkdtemp(prefix='conv-snap-'))
    url = f'http://127.0.0.1:{port}/?scene={scene}&theme={theme}&paused=1{extra}'
    try:
        r = subprocess.run([EDGE, '--headless=new', '--no-first-run', '--disable-gpu', f'--user-data-dir={profile}',
                            f'--virtual-time-budget={wait_ms}', '--dump-dom', url], timeout=90, capture_output=True)
        m = re.search(rb'<html[^>]*\sdata-errs="([^"]*)"', r.stdout)
        if not m:
            return None
        return json.loads(htmlmod.unescape(m.group(1).decode('utf-8', 'replace')))
    finally:
        shutil.rmtree(profile, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('out')
    ap.add_argument('shots', nargs='*')
    ap.add_argument('--port', type=int, default=4311)
    ap.add_argument('--wait', type=int, default=4000, help='virtual time budget in ms before the capture')
    ap.add_argument('--extra', default='', help='extra query string, e.g. "&update=1"')
    ap.add_argument('--errors', action='store_true', help='also report uncaught JS errors per scene')
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    shots = a.shots or [f'{s}:{t}' for s in SCENES for t in ('dark', 'light')]

    httpd = preview.serve(a.port)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    # Warm the ffmpeg fixtures so captures don't race their generation.
    for name in ('frame-src', 'frame-out', 'still-src', 'still-out', 'audio-src', 'audio-out', 'video', 'cover'):
        preview.fixture(name, 0)
    if any(sp.split(':')[0].startswith('compare') for sp in shots):
        # Every second of the compare clip, so the filmstrip and scrubbing never wait on ffmpeg.
        # Cached in %TEMP%\converter-preview, so only the first run pays for this.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max(2, (os.cpu_count() or 4) // 2)) as pool:
            list(pool.map(lambda sec: preview.fixture('frame-out', sec), range(91)))
    ok = True
    had_errors = False
    try:
        for spec in shots:
            parts = spec.split(':')
            scene, theme = parts[0], (parts[1] if len(parts) > 1 else 'dark')
            size = parts[2] if len(parts) > 2 else '1220x800'
            p = shoot(a.port, out, scene, theme, size, a.wait, a.extra)
            print(f'{"ok  " if p else "FAIL"} {spec} -> {p or "-"}', flush=True)
            ok &= bool(p)
            if a.errors:
                errs = js_errors(a.port, scene, theme, a.wait, a.extra)
                if errs is None:
                    print(f'     {spec}: could not read errors (did the page load?)', flush=True)
                    had_errors = True
                elif errs:
                    print(f'     {spec}: {len(errs)} JS error(s):', *errs, sep='\n       ', flush=True)
                    had_errors = True
    finally:
        httpd.shutdown()
    sys.exit(1 if not ok else 2 if had_errors else 0)


if __name__ == '__main__':
    main()
