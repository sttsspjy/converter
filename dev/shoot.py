"""Screenshots of the real Converter window, driven by a scenario.

It launches the actual app in this process (app.create_app, the same window, Api and queue
the user gets), with APPDATA / LOCALAPPDATA pointed at a scratch profile so the real settings,
single-instance lock and WebView2 data are never touched. It captures only its own window,
with Win32 PrintWindow(hwnd, hdc, PW_CLIENTONLY | PW_RENDERFULLCONTENT) into a DIB: never the
screen or a screen region. It exits by itself when the scenario ends (or after --timeout).

Usage, from the repo root:
    .venv\\Scripts\\python dev\\shoot.py                       the default scenario (below)
    .venv\\Scripts\\python dev\\shoot.py --scenario steps.json
    .venv\\Scripts\\python dev\\shoot.py shot=empty add=@demo/cells.gif wait=probed shot=one-gif

Options:
    --out DIR         where PNGs go (default .overnight/shots)
    --profile DIR     scratch profile root (default .overnight/scratch/shoot-profile)
    --demo DIR        demo media (default .overnight/scratch/demo), made with ffmpeg if missing
    --size WxH        resize the window at the start (default: the app's own size, 1220x800 fresh)
    --timeout SEC     hard stop for the whole run (default 600)
    --keep-settings   keep the scratch settings from the last run (default: start fresh)
    --no-on-top       don't keep the window above others (occluded windows may paint late)

Steps, as `name=value` arguments or a JSON list of {"name": value} objects:
    add=PATH[,PATH]     add files/folders; "@demo/..." is inside the demo folder
    wait=probed|done|SEC  until nothing is probing / nothing is queued or running / seconds
    settings=JSON       api.save_settings(patch), e.g. settings={"video":{"mode":"size"}}
    reload              reload the page (after settings, so the UI reads them again)
    start[=JSON]        api.start(); a JSON value is {"ids": [...], "overrides": {...}}
    clear=finished|all  api.clear()
    js=CODE             run JavaScript in the page and print the result
    sleep=SEC           wait
    resize=WxH          resize the window (logical px)
    maximize / restore  window state
    theme=dark|light|system   the page's prefers-color-scheme (and matching title bar)
    shot=NAME[.png]     capture the client area; shot=NAME:frame includes the title bar

Default scenario: empty window, five kinds of files added, converting, all done, and the
finished list again in the light theme with the title bar.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

DEFAULT_SCENARIO = [
    {'shot': '01-empty'},
    {'add': ['@demo/Gameplay 2026-12-09 23-41-07.mp4', '@demo/보스전 클러치.mp4', '@demo/cells.gif',
             '@demo/Lumen Park - Night Drive', '@demo/IMG_2041.jpg']},
    {'wait': 'probed'},
    {'shot': '02-added'},
    {'start': None},
    {'sleep': 1.2},
    {'shot': '03-converting'},
    {'wait': 'done'},
    {'shot': '04-done'},
    {'shot': '05-done-titlebar:frame'},
    {'theme': 'light'},
    {'sleep': 1.0},
    {'shot': '06-done-light:frame'},
]

FONT = 'C\\:/Windows/Fonts/segoeuib.ttf'


# ── demo media ─────────────────────────────────────────────────────────────

def ff(*args, cwd=None):
    """ffmpeg into a .part file renamed at the end, so an interrupted run never leaves a
    half-written file that later runs would take as done."""
    out = Path(args[-1])
    part = out.with_name(f'{out.stem}.part{out.suffix}')
    subprocess.run(['ffmpeg', '-hide_banner', '-v', 'error', '-y', *args[:-1], str(part)], check=True, cwd=cwd,
                   creationflags=0x08000000 if os.name == 'nt' else 0, timeout=600)
    os.replace(part, out)


def make_demo(d: Path):
    """Realistic-looking media, generated (nothing downloaded). Skips files that exist."""
    d.mkdir(parents=True, exist_ok=True)

    def need(name):
        return not (d / name).exists()

    def clip(name, secs, x, y, label):
        # A zoom into the Mandelbrot set: fine detail and constant motion, hard to compress
        # like real gameplay, with a HUD, grain and a stereo synth track.
        ff('-f', 'lavfi', '-i',
           f'mandelbrot=s=1920x1080:r=60:start_scale=0.02:end_scale=0.0004:end_pts={secs * 90}:'
           f'start_x={x}:start_y={y}:maxiter=256:inner=mincol:outer=normalized_iteration_count,'
           'eq=saturation=0.72:contrast=1.08:brightness=-0.05,vignette=PI/5,noise=alls=3:allf=t,'
           'drawbox=x=48:y=40:w=360:h=22:color=black@0.55:t=fill,'
           'drawbox=x=52:y=44:w=262:h=14:color=0x3ddc97@0.95:t=fill,'
           f"drawtext=fontfile='{FONT}':text='{label}   %{{eif\\:n*13\\:d}}':x=w-tw-56:y=36:"
           'fontsize=34:fontcolor=white:shadowx=2:shadowy=2',
           '-f', 'lavfi', '-i',
           "aevalsrc='0.10*sin(2*PI*110*t)*(1+0.5*sin(2*PI*2*t))+0.05*sin(2*PI*330*t)+0.03*random(0)'"
           ':s=48000:c=stereo',
           '-t', str(secs), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p',
           '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', str(d / name))

    if need('Gameplay 2026-12-09 23-41-07.mp4'):
        clip('Gameplay 2026-12-09 23-41-07.mp4', 10, -0.7453, 0.1127, 'STAGE 3')
    if need('보스전 클러치.mp4'):
        clip('보스전 클러치.mp4', 5, -0.1011, 0.9563, 'BOSS')
    if need('cells.gif'):
        # Sources are endless: end them in the graph, or palettegen waits (and buffers) forever.
        ff('-f', 'lavfi', '-i', 'life=s=160x90:mold=10:r=15:ratio=0.12:death_color=#13202e:life_color=#ffd166,'
           'trim=duration=4,scale=480:270:flags=neighbor,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse',
           str(d / 'cells.gif'))
    if need('IMG_2041.jpg'):
        ff('-f', 'lavfi', '-i', 'mandelbrot=s=4032x3024:start_scale=0.08:start_x=-0.7445:start_y=0.1215:'
           'maxiter=400:inner=mincol:outer=normalized_iteration_count,trim=end_frame=1,'
           'eq=saturation=0.6:gamma=1.1,noise=alls=4', '-frames:v', '1', '-q:v', '2', str(d / 'IMG_2041.jpg'))
    album = d / 'Lumen Park - Night Drive'
    album.mkdir(exist_ok=True)
    cover = album / 'cover.jpg'
    if not cover.exists():
        ff('-f', 'lavfi', '-i', 'gradients=s=1000x1000:c0=0x120c2b:c1=0x7a1f5c:c2=0xff8a5b:x0=0:y0=0:x1=0:y1=1000:'
           'nb_colors=3:speed=0,trim=end_frame=1,'
           f"drawtext=fontfile='{FONT}':text='NIGHT DRIVE':x=(w-tw)/2:y=h*0.62:fontsize=96:fontcolor=white@0.92,"
           f"drawtext=fontfile='{FONT}':text='Lumen Park':x=(w-tw)/2:y=h*0.62+120:fontsize=44:"
           'fontcolor=white@0.7', '-frames:v', '1', '-q:v', '2', str(cover))
    tracks = [('01 Neon Arcade', 'Neon Arcade', 110), ('02 Overpass', 'Overpass', 98), ('03 밤의 끝', '밤의 끝', 82)]
    for i, (fname, title, hz) in enumerate(tracks, 1):
        out = album / f'{fname}.flac'
        if out.exists():
            continue
        pad = (f"0.08*sin(2*PI*{hz}*t)+0.05*sin(2*PI*{hz * 1.5}*t)+0.04*sin(2*PI*{hz * 2.52}*t)"
               f"+0.18*exp(-12*mod(t,0.5))*sin(2*PI*55*t)+0.02*random(0)")
        ff('-f', 'lavfi', '-i', f"aevalsrc='{pad}|{pad}':s=44100", '-i', str(cover),
           '-map', '0:a', '-map', '1:v', '-t', '24', '-c:a', 'flac', '-sample_fmt', 's16', '-c:v', 'copy',
           '-disposition:v', 'attached_pic', '-metadata', f'title={title}', '-metadata', 'artist=Lumen Park',
           '-metadata', 'album=Night Drive', '-metadata', f'track={i}/3', '-metadata', 'date=2026',
           '-metadata', 'genre=Synthwave', str(out))


# ── window capture ─────────────────────────────────────────────────────────

def capture(hwnd: int, path: Path, frame: bool = False):
    """PrintWindow into a 32-bit top-down DIB, then a PNG. Only this window, never the screen."""
    import ctypes
    from ctypes import wintypes

    from PIL import Image
    u32, g32 = ctypes.WinDLL('user32'), ctypes.WinDLL('gdi32')
    dwm = ctypes.WinDLL('dwmapi')
    u32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
    g32.CreateCompatibleDC.argtypes = [wintypes.HDC]
    g32.CreateCompatibleDC.restype = wintypes.HDC
    g32.CreateDIBSection.argtypes = [wintypes.HDC, ctypes.c_void_p, wintypes.UINT,
                                     ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD]
    g32.CreateDIBSection.restype = wintypes.HBITMAP
    g32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
    g32.SelectObject.restype = wintypes.HGDIOBJ
    g32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
    g32.DeleteDC.argtypes = [wintypes.HDC]

    r = wintypes.RECT()
    crop = None
    if frame:
        u32.GetWindowRect(hwnd, ctypes.byref(r))
        ext = wintypes.RECT()   # the visible frame, without the invisible resize borders
        if dwm.DwmGetWindowAttribute(wintypes.HWND(hwnd), 9, ctypes.byref(ext), ctypes.sizeof(ext)) == 0:
            crop = (ext.left - r.left, ext.top - r.top, ext.right - r.left, ext.bottom - r.top)
        w, h = r.right - r.left, r.bottom - r.top
    else:
        u32.GetClientRect(hwnd, ctypes.byref(r))
        w, h = r.right, r.bottom

    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [('biSize', wintypes.DWORD), ('biWidth', wintypes.LONG), ('biHeight', wintypes.LONG),
                    ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD),
                    ('biSizeImage', wintypes.DWORD), ('biXPelsPerMeter', wintypes.LONG),
                    ('biYPelsPerMeter', wintypes.LONG), ('biClrUsed', wintypes.DWORD),
                    ('biClrImportant', wintypes.DWORD)]
    bmi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
    dc = g32.CreateCompatibleDC(None)
    bits = ctypes.c_void_p()
    bmp = g32.CreateDIBSection(dc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
    old = g32.SelectObject(dc, bmp)
    try:
        PW_CLIENTONLY, PW_RENDERFULLCONTENT = 0x1, 0x2
        if not u32.PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT | (0 if frame else PW_CLIENTONLY)):
            raise RuntimeError('PrintWindow failed')
        img = Image.frombuffer('RGB', (w, h), ctypes.string_at(bits, w * h * 4), 'raw', 'BGRX', 0, 1).copy()
    finally:
        g32.SelectObject(dc, old)
        g32.DeleteObject(bmp)
        g32.DeleteDC(dc)
    if crop:
        img = img.crop(crop)
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path)
    return img


# ── scenario ───────────────────────────────────────────────────────────────

def parse_steps(argv_steps: list[str]) -> list[dict]:
    steps = []
    for a in argv_steps:
        name, eq, value = a.partition('=')
        if not eq:
            steps.append({name: None})
        elif name in ('settings', 'start'):
            steps.append({name: json.loads(value)})
        elif name == 'add':
            steps.append({name: value.split(',')})
        else:
            steps.append({name: value})
    return steps


class Runner:
    def __init__(self, api, window, args):
        self.api, self.window, self.args = api, window, args
        self.ok = True
        self.shots: list[str] = []

    def log(self, *a):
        print('[shoot]', *a, flush=True)

    def hwnd(self) -> int:
        return int(self.window.native.Handle.ToInt64())

    def resolve(self, p: str) -> str:
        if p.startswith('@demo/'):
            return str(self.args.demo / p[len('@demo/'):])
        return str(Path(p).resolve())

    def jobs(self):
        with self.api._queue.lock:
            return list(self.api._queue.jobs.values())

    def settle(self, secs=1.0):
        time.sleep(secs)    # the UI polls every 250-800 ms, then animates

    def run(self, steps):
        try:
            self.window.events.loaded.wait(60)
            self.window.events.shown.wait(30)
            # WebView2 stores the scheme in the profile: undo a theme= step from an earlier run.
            self.set_scheme('system')
            time.sleep(1.5)          # init() and the first poll
            if self.args.size:
                self.window.resize(*self.args.size)
                time.sleep(0.5)
            for step in steps:
                (name, value), = step.items()
                self.log(name, '' if value is None else value)
                getattr(self, 'do_' + name.replace('-', '_'))(value)
        except Exception:
            self.ok = False
            traceback.print_exc()
        finally:
            self.finish()

    def finish(self):
        q = self.api._queue
        q.kill_all()
        deadline = time.time() + 10
        while q.busy() and time.time() < deadline:
            time.sleep(0.1)
        for j in self.jobs():
            self.log(f'  {j.status:<11} {j.name}  {j.summary or ""}  {j.out_size or ""}  {j.error or ""}')
        try:
            self.window.destroy()
        except Exception:
            traceback.print_exc()

    # steps
    def do_add(self, paths):
        res = self.api.add_paths([self.resolve(p) for p in (paths if isinstance(paths, list) else [paths])])
        self.log('  added', res)

    def do_wait(self, what):
        if what not in ('probed', 'done'):
            time.sleep(float(what))
            return
        deadline = time.time() + self.args.timeout
        while time.time() < deadline:
            jobs = self.jobs()
            probing = any(j.status == 'probing' for j in jobs)
            thumbs = all(j.thumb or j.status != 'ready' or j.kind == 'audio' for j in jobs)
            if what == 'probed' and not probing and thumbs:
                break
            if what == 'done' and not probing and not self.api._queue.busy():
                break
            time.sleep(0.2)
        else:
            raise TimeoutError(f'wait={what} timed out')
        self.settle()

    def do_settings(self, patch):
        self.api.save_settings(patch)

    def do_reload(self, _):
        self.window.evaluate_js('location.reload()')
        time.sleep(2.0)

    def do_start(self, value):
        value = value or {}
        n = self.api.start(value.get('ids'), value.get('overrides'))
        self.log('  started', n)

    def do_clear(self, which):
        self.api.clear(which or 'finished')

    def do_js(self, code):
        self.log('  =>', self.window.evaluate_js(code))

    def do_sleep(self, secs):
        time.sleep(float(secs))

    def do_resize(self, size):
        w, h = (int(v) for v in str(size).lower().split('x'))
        self.window.resize(w, h)
        self.settle(0.6)

    def do_maximize(self, _):
        self.window.maximize()
        self.settle(0.6)

    def do_restore(self, _):
        self.window.restore()
        self.settle(0.6)

    def do_theme(self, scheme):
        self.set_scheme(scheme)
        self.settle(0.6)

    def set_scheme(self, scheme):
        import app
        from converter import winchrome
        from Microsoft.Web.WebView2.Core import CoreWebView2PreferredColorScheme as Scheme
        from System import Action
        form = self.window.native
        value = {'dark': Scheme.Dark, 'light': Scheme.Light}.get(scheme, Scheme.Auto)

        def apply():
            form.browser.webview.CoreWebView2.Profile.PreferredColorScheme = value
        form.Invoke(Action(apply))
        dark = scheme == 'dark' if scheme in ('dark', 'light') else app.system_dark()
        winchrome.set_chrome(self.hwnd(), dark, *app.CHROME['dark' if dark else 'light'])

    def do_shot(self, name):
        name, _, mode = str(name).partition(':')
        path = self.args.out / (name if name.endswith('.png') else name + '.png')
        img = capture(self.hwnd(), path, frame=mode == 'frame')
        lo, hi = img.convert('L').getextrema()
        if hi - lo < 4:           # a blank frame: WebView2 hadn't painted yet
            time.sleep(1.0)
            img = capture(self.hwnd(), path, frame=mode == 'frame')
        self.shots.append(str(path))
        bar = getattr(self.api, '_taskbar', None)
        self.log('  saved', path, img.size, 'taskbar', bar.applied if bar else None)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('steps', nargs='*')
    ap.add_argument('--scenario', type=Path)
    ap.add_argument('--out', type=Path, default=ROOT / '.overnight' / 'shots')
    ap.add_argument('--profile', type=Path, default=ROOT / '.overnight' / 'scratch' / 'shoot-profile')
    ap.add_argument('--demo', type=Path, default=ROOT / '.overnight' / 'scratch' / 'demo')
    ap.add_argument('--size')
    ap.add_argument('--timeout', type=float, default=600)
    ap.add_argument('--keep-settings', action='store_true')
    ap.add_argument('--no-on-top', action='store_true')
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass
    args.size = tuple(int(v) for v in args.size.lower().split('x')) if args.size else None
    args.out, args.demo, args.profile = args.out.resolve(), args.demo.resolve(), args.profile.resolve()
    if args.scenario:
        steps = json.loads(args.scenario.read_text('utf-8'))
    elif args.steps:
        steps = parse_steps(args.steps)
    else:
        steps = DEFAULT_SCENARIO

    # A scratch profile, set before anything reads APPDATA / LOCALAPPDATA.
    appdata, local = args.profile / 'appdata', args.profile / 'localappdata'
    appdata.mkdir(parents=True, exist_ok=True)
    local.mkdir(parents=True, exist_ok=True)
    os.environ['APPDATA'], os.environ['LOCALAPPDATA'] = str(appdata), str(local)
    settings_file = appdata / 'Converter' / 'settings.json'
    converted = args.demo / 'Converted'
    if not args.keep_settings:
        settings_file.unlink(missing_ok=True)
        shutil.rmtree(converted, ignore_errors=True)
        settings_file.parent.mkdir(parents=True, exist_ok=True)
        settings_file.write_text(json.dumps({'output': {'mode': 'folder', 'folder': str(converted),
                                                        'conflict': 'overwrite'}}), 'utf-8')

    make_demo(args.demo)

    sys.path.insert(0, str(ROOT))
    import app
    from converter.tools import TOOLS
    if sys.platform == 'win32':
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID('Converter.ShootHarness')

    api, window, srv = app.create_app([], on_top=not args.no_on_top, focus=False)
    TOOLS._hw_done.wait(30)
    runner = Runner(api, window, args)
    threading.Thread(target=runner.run, args=(steps,), daemon=True, name='scenario').start()

    def watchdog():
        time.sleep(args.timeout)
        print('[shoot] timed out, closing', flush=True)
        runner.ok = False
        try:
            api._queue.kill_all()
            window.destroy()
        except Exception:
            pass
        time.sleep(15)
        os._exit(3)
    threading.Thread(target=watchdog, daemon=True, name='watchdog').start()

    app.run(api, srv)
    print('[shoot]', 'done' if runner.ok else 'FAILED', f'{len(runner.shots)} shots in {args.out}', flush=True)
    sys.exit(0 if runner.ok else 1)


if __name__ == '__main__':
    main()
