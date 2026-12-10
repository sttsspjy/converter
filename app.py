"""Converter: a desktop front-end for ffmpeg / opusenc.

Run with:  .venv\\Scripts\\pythonw.exe app.py [files or folders…]
If an instance is already open, the paths are handed to it instead.
"""
from __future__ import annotations

import json
import logging
import os
import secrets
import socket
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from converter.paths import LOCAL_DIR, RES_DIR  # noqa: E402

LOCAL_DIR.mkdir(parents=True, exist_ok=True)
LOCK = LOCAL_DIR / 'instance.json'

# The native title bar and the window background before the page paints, per theme:
# (caption / background color, caption text color). Match the UI's top surface so there is
# no white flash and no seam; the UI also sends its colors through api.set_chrome().
CHROME = {'dark': ('#1e1d1b', '#f2efe8'), 'light': ('#e8e7e3', '#1c1b18')}   # --bed, --ink
DEFAULT_SIZE = (1220, 800)
MIN_SIZE = (960, 640)

if sys.stderr is None or sys.stdout is None:   # pythonw / windowed exe: no console
    _log = open(LOCAL_DIR / 'converter.log', 'a', encoding='utf-8', buffering=1)
    sys.stdout = sys.stdout or _log
    sys.stderr = sys.stderr or _log
logging.basicConfig(level=logging.WARNING, stream=sys.stderr,
                    format='%(asctime)s %(levelname)s %(name)s: %(message)s')


def forward_to_running(paths: list[str]) -> bool:
    try:
        meta = json.loads(LOCK.read_text('utf-8'))
        if sys.platform == 'win32' and meta.get('pid'):
            # We were just launched by the user, so we may hand the foreground to the running
            # window; otherwise its SetForegroundWindow only flashes the taskbar button.
            import ctypes
            ctypes.windll.user32.AllowSetForegroundWindow(int(meta['pid']))
        with socket.create_connection(('127.0.0.1', meta['port']), timeout=1.5) as s:
            s.sendall(json.dumps({'token': meta['token'], 'paths': paths}).encode('utf-8'))
            s.shutdown(socket.SHUT_WR)
            return s.recv(16) == b'ok'
    except Exception:
        return False


def listen_for_instances(on_paths) -> socket.socket:
    token = secrets.token_hex(16)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(('127.0.0.1', 0))
    srv.listen(8)
    LOCK.write_text(json.dumps({'port': srv.getsockname()[1], 'token': token, 'pid': os.getpid()}), 'utf-8')

    def loop():
        while True:
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            with conn:
                try:
                    conn.settimeout(3)
                    data = b''
                    while chunk := conn.recv(65536):
                        data += chunk
                    msg = json.loads(data.decode('utf-8'))
                    if msg.get('token') == token:
                        conn.sendall(b'ok')
                        # Off this loop: adding a big folder takes a while, and a second
                        # instance waiting meanwhile would time out and open its own window.
                        threading.Thread(target=on_paths, args=(msg.get('paths') or [],),
                                         daemon=True, name='forwarded').start()
                except Exception:
                    pass
    threading.Thread(target=loop, daemon=True, name='instance').start()
    return srv


def system_dark() -> bool:
    try:
        import winreg
        k = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                           r'Software\Microsoft\Windows\CurrentVersion\Themes\Personalize')
        return winreg.QueryValueEx(k, 'AppsUseLightTheme')[0] == 0
    except Exception:
        return True


def create_app(paths: list[str], *, on_top: bool = False, focus: bool = True):
    """Build the Api and the window and hook everything up; webview.start() runs it.
    Returns (api, window, instance_socket). dev/shoot.py reuses this."""
    import webview
    from webview.dom import DOMEventHandler

    from converter import winchrome
    from converter.api import APP_TITLE, Api

    api = Api()
    dark = system_dark()
    caption, text = CHROME['dark' if dark else 'light']
    saved = api._settings.section('general').get('window')
    bounds = winchrome.initial_bounds(saved, DEFAULT_SIZE, MIN_SIZE)
    place = {k: bounds[k] for k in ('x', 'y', 'width', 'height') if k in bounds}
    window = webview.create_window(
        APP_TITLE, url=str(RES_DIR / 'ui' / 'index.html'), js_api=api,
        min_size=MIN_SIZE, maximized=bounds['maximized'], background_color=caption, text_select=False,
        on_top=on_top, focus=focus, **place,
    )
    api._bind(window)

    def before_show():
        # GUI thread, window created but not shown yet: exact bounds and title bar colors
        # now, so the first frame on screen is already right.
        try:
            hwnd = int(window.native.Handle.ToInt64())
        except Exception:
            return
        winchrome.apply_exact_bounds(hwnd, bounds)
        if bounds['maximized'] and bounds.get('exact'):
            # SetWindowPos on the hidden form makes WinForms re-read the placement and drop the
            # Maximized state pywebview set. Set it again; the exact rect stays the restore
            # rect, so it also maximizes on the monitor it was closed on.
            try:
                form = window.native
                form.WindowState = type(form.WindowState).Maximized
            except Exception:
                pass
        winchrome.set_chrome(hwnd, dark, caption, text)

    def on_closing():
        ok = api._on_closing()
        if ok is not False:
            api._save_bounds()
        return ok

    window.events.before_show += before_show
    window.events.shown += api._on_shown
    window.events.closing += on_closing

    def push_added(result):
        try:
            window.evaluate_js(f'window.onFilesAdded && window.onFilesAdded({json.dumps(result)})')
        except Exception:
            pass

    def on_drop(e):
        files = (e.get('dataTransfer') or {}).get('files') or []
        dropped = [f.get('pywebviewFullPath') for f in files if f.get('pywebviewFullPath')]
        push_added(api.add_paths(dropped) if dropped else {'added': 0, 'skipped': len(files)})

    def on_forwarded(more):
        try:
            window.restore()
            hwnd = api._hwnd()
            if hwnd:
                import ctypes
                ctypes.windll.user32.SetForegroundWindow(hwnd)
        except Exception:
            pass
        if more:
            push_added(api.add_paths(more))

    hooked = threading.Event()

    def on_loaded():
        if hooked.is_set():
            return
        hooked.set()
        window.dom.document.events.drop += DOMEventHandler(on_drop, True, True)
        if paths:
            push_added(api.add_paths(paths))

    window.events.loaded += on_loaded
    srv = listen_for_instances(on_forwarded)
    return api, window, srv


def ui_fingerprint(root: Path) -> str:
    """Changes whenever any file under ui/ does (an update, or an edit in a source checkout)."""
    import hashlib
    h = hashlib.sha1()
    for f in sorted(p for p in root.rglob('*') if p.is_file()):
        st = f.stat()
        h.update(f'{f.relative_to(root).as_posix()}|{st.st_size}|{st.st_mtime_ns}\n'.encode('utf-8'))
    return h.hexdigest()


def refresh_web_cache(storage: Path, ui_root: Path):
    """Drop WebView2's HTTP cache when the UI files changed since the last launch.

    pywebview serves ui/ from a fixed localhost port without Cache-Control (bottle's static_file
    replaces the no-store header pywebview sets), so WebView2 caches the files heuristically and,
    after an update, could show the previous version's pages and scripts."""
    import shutil
    mark = storage / 'ui-fingerprint.txt'
    try:
        now = ui_fingerprint(ui_root)
        if mark.is_file() and mark.read_text('ascii').strip() == now:
            return
        for sub in ('Cache', 'Code Cache'):
            shutil.rmtree(storage / 'EBWebView' / 'Default' / sub, ignore_errors=True)
        storage.mkdir(parents=True, exist_ok=True)
        mark.write_text(now, 'ascii')
    except OSError as e:
        logging.getLogger('converter').warning('could not refresh the web cache: %s', e)


def run(api, srv):
    import webview
    refresh_web_cache(LOCAL_DIR / 'webview', RES_DIR / 'ui')
    webview.start(debug=os.environ.get('CONVERTER_DEBUG') == '1', icon=str(RES_DIR / 'assets' / 'icon.ico'),
                  storage_path=str(LOCAL_DIR / 'webview'), private_mode=False)

    # Window closed: give cancelled jobs a moment to delete their partial files.
    srv.close()
    try:
        LOCK.unlink(missing_ok=True)
    except OSError:
        pass
    deadline = time.time() + 4
    while api._queue.busy() and time.time() < deadline:
        time.sleep(0.1)
    api._shutdown()


def main():
    paths = [os.path.abspath(a) for a in sys.argv[1:] if not a.startswith('--')]
    if forward_to_running(paths):
        return

    if sys.platform == 'win32':
        import ctypes
        # Own taskbar identity, so Windows shows our icon instead of Python's.
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID('Converter.MediaConverter')
        # Lets the installer notice a running copy before replacing files.
        _mutex = ctypes.windll.kernel32.CreateMutexW(None, False, 'ConverterAppMutex')  # noqa: F841

    api, _window, srv = create_app(paths)
    run(api, srv)


if __name__ == '__main__':
    main()
