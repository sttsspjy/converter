"""Methods the web UI calls through pywebview's js_api bridge."""
from __future__ import annotations

import ctypes
import json
import os
import subprocess
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

import webview

from . import REPO, __version__, clipboard, tasks, winchrome
from .compare import Compare
from .fetch import SOURCES, Fetcher, missing_tools
from .jobs import Queue
from .mediaserver import MediaServer
from .probe import MEDIA_EXTS, frame_at
from .settings import DEFAULTS, Settings
from .tools import IS_WIN, TOOLS

APP_TITLE = 'Converter'


class Api:
    def __init__(self):
        self._settings = Settings()
        self._window: webview.Window | None = None
        self._queue = Queue(self._settings, on_idle=self._on_idle)
        self._compare = Compare(self._queue.get)
        self._media = MediaServer(self._compare)
        self._compare.urls = self._media
        self._last_title = APP_TITLE
        self._hwnd_cache: int | None = None
        self._taskbar: winchrome.TaskbarProgress | None = None
        self._closed = threading.Event()
        self._fetcher = Fetcher(on_done=self._tools_changed)
        self._tools_rev = 0
        threading.Thread(target=TOOLS.detect_hw, daemon=True).start()

    def _bind(self, window):
        self._window = window

    # ── bootstrap ──
    def init(self) -> dict:
        return {
            'settings': self._settings.get(),
            'defaults': DEFAULTS,
            'quality_names': tasks.QUALITY_NAMES,
            'version': __version__,
            'repo': REPO,
            'platform': {'win11': winchrome.is_win11()},
            **self.tools_info(),
        }

    # ── external tools ──
    def tools_info(self) -> dict:
        return {
            'caps': TOOLS.caps(),
            'missing': missing_tools(),
            'sources': {k: {'label': v['label'], 'size': v['size']} for k, v in SOURCES.items()},
            'tools_rev': self._tools_rev,
        }

    def fetch_tools(self, names: list) -> bool:
        return self._fetcher.start(list(names))

    def cancel_fetch(self):
        self._fetcher.cancel()

    def _tools_changed(self):
        TOOLS._hw_done.wait(timeout=30)
        self._tools_rev += 1

    def check_update(self) -> dict | None:
        """Newer GitHub release, if any. Silent on any failure (offline etc.)."""
        try:
            req = urllib.request.Request(f'https://api.github.com/repos/{REPO}/releases/latest',
                                         headers={'User-Agent': f'Converter/{__version__}',
                                                  'Accept': 'application/vnd.github+json'})
            with urllib.request.urlopen(req, timeout=6) as r:
                data = json.loads(r.read().decode('utf-8'))
            tag = str(data.get('tag_name', '')).lstrip('v')

            def key(v):
                return tuple(int(x) if x.isdigit() else 0 for x in v.split('.')[:3])
            if tag and key(tag) > key(__version__):
                return {'version': tag, 'url': data.get('html_url')}
        except Exception:
            pass
        return None

    def open_url(self, url: str):
        allowed = (f'https://github.com/{REPO}', 'https://ffmpeg.org', 'https://opus-codec.org')
        if isinstance(url, str) and url.startswith(allowed):
            webbrowser.open(url)

    # ── queue ──
    def poll(self, since: int = 0) -> dict:
        snap = self._queue.snapshot(since)
        snap['fetch'] = self._fetcher.snapshot()
        snap['tools_rev'] = self._tools_rev
        self._update_title()
        return snap

    def add_paths(self, paths: list) -> dict:
        if not (TOOLS.ffmpeg and TOOLS.ffprobe):
            return {'added': 0, 'skipped': 0, 'needs_ffmpeg': True}
        return self._queue.add_paths([p for p in paths if p])

    def pick_files(self) -> dict | None:
        exts = ';'.join(f'*{e}' for e in sorted(MEDIA_EXTS))
        res = self._window.create_file_dialog(
            webview.FileDialog.OPEN, allow_multiple=True,
            file_types=(f'Media files ({exts})', 'All files (*.*)'))
        return self.add_paths(list(res)) if res else None

    def pick_folder(self) -> dict | None:
        res = self._window.create_file_dialog(webview.FileDialog.FOLDER)
        return self.add_paths(list(res)) if res else None

    def choose_output_folder(self) -> dict | None:
        current = self._settings.section('output')
        res = self._window.create_file_dialog(webview.FileDialog.FOLDER, directory=current.get('folder') or '')
        if not res:
            return None
        folder = res[0] if isinstance(res, (list, tuple)) else res
        recent = [folder] + [r for r in current.get('recent', []) if r.lower() != folder.lower()]
        return self._settings.update({'output': {'mode': 'folder', 'folder': folder, 'recent': recent[:5]}})

    def set_task(self, job_id: str, task: str):
        self._queue.set_task(job_id, task)

    def set_trim(self, job_id: str, start, end):
        self._queue.set_trim(job_id, start, end)

    def remove(self, ids: list):
        self._queue.remove(ids)

    def clear(self, which: str = 'finished'):
        self._queue.clear(which)

    def start(self, ids: list | None = None, overrides: dict | None = None) -> int:
        """Queue jobs. `overrides` changes their task settings for this run only, e.g.
        start([id], {'encoder': 'cpu'}) for "Retry on CPU"; unknown keys are ignored."""
        return self._queue.start(ids, overrides if isinstance(overrides, dict) else None)

    def cancel(self, ids: list | None = None):
        self._queue.cancel(ids)

    def reorder(self, ids: list):
        """New queue order; ids not listed keep their order after the listed ones."""
        self._queue.reorder([i for i in (ids or []) if isinstance(i, str)])

    # ── settings / preview ──
    def save_settings(self, patch: dict) -> dict:
        return self._settings.update(patch)

    def preview(self) -> dict:
        """Per-job plan summaries for the current settings (ready jobs only)."""
        s = self._settings.get()
        caps = TOOLS.caps()
        out = {}
        with self._queue.lock:
            jobs = list(self._queue.jobs.values())
        for job in jobs:
            if job.status not in ('ready', 'error', 'cancelled') or not job.task or not job.info:
                continue
            try:
                plan = tasks.PLANNERS[job.task](job.info, s[job.task], job.trim, caps)
                out[job.id] = {'summary': plan['summary'], 'estimate': plan.get('estimate')}
            except tasks.PlanError as e:
                # problem_kind + data let the UI offer the fix, e.g. too_long with need_mb.
                out[job.id] = {**e.data, 'problem': str(e), 'problem_kind': e.kind}
            except Exception as e:  # noqa: BLE001
                out[job.id] = {'problem': str(e), 'problem_kind': None}
        return out

    # ── files ──
    def reveal(self, path: str) -> bool:
        """Show the file selected in Explorer. False when it no longer exists."""
        if not path or not os.path.exists(path):
            return False
        try:
            if IS_WIN:
                subprocess.Popen(['explorer', '/select,', os.path.normpath(path)])
            else:
                subprocess.Popen(['xdg-open', str(Path(path).parent)])
            return True
        except OSError:
            return False

    def open_path(self, path: str) -> bool:
        """Open the file in its default app. Without one (an .opus file on a fresh Windows), Windows'
        "Open with" dialog is shown instead. False when the file is gone or nothing could be opened."""
        if not path or not os.path.exists(path):
            return False
        try:
            if IS_WIN:
                os.startfile(path)
            else:
                subprocess.Popen(['xdg-open', path])
            return True
        except OSError:
            if not IS_WIN:
                return False
        try:
            subprocess.Popen(['rundll32.exe', 'shell32.dll,OpenAs_RunDLL', os.path.normpath(path)])
            return True
        except OSError:
            return False

    def media_url(self, job_id: str, which: str = 'src') -> str | None:
        """Streamable URL of a job's source ('src') or finished output ('out')."""
        job = self._queue.get(job_id)
        if job is None or which not in ('src', 'out'):
            return None
        if which == 'out' and not self._compare.media_path(job_id, 'out'):
            return None
        return self._media.media_url(job_id, which)

    def compare_info(self, job_id: str) -> dict | None:
        """Everything the compare sheet needs for a finished job (see .overnight/API.md)."""
        return self._compare.info(job_id)

    def copy_file(self, job_id: str) -> bool:
        """Put the finished output on the clipboard as a file (Ctrl+V pastes the file)."""
        out = self._compare.media_path(job_id, 'out')
        return bool(out) and clipboard.copy_files([out], self._hwnd())

    def frame(self, job_id: str, t: float) -> str | None:
        job = self._queue.get(job_id)
        return frame_at(job.path, float(t)) if job else None

    # ── window chrome ──
    def _update_title(self):
        active, total, frac = self._queue.overall()
        title = f'{round(frac * 100)}%, {active} left – {APP_TITLE}' if active else APP_TITLE
        if title != self._last_title and self._window:
            self._last_title = title
            try:
                self._window.set_title(title)
            except Exception:
                pass

    def _hwnd(self) -> int | None:
        if self._hwnd_cache:
            return self._hwnd_cache
        try:
            return int(self._window.native.Handle.ToInt64())
        except Exception:
            return None

    def set_chrome(self, dark: bool, caption: str, text: str):
        """The UI's top-surface and text colors (#rrggbb) for the native title bar."""
        winchrome.set_chrome(self._hwnd(), bool(dark), caption if isinstance(caption, str) else None,
                             text if isinstance(text, str) else None)

    def _on_shown(self):
        """The window is on screen: start driving the taskbar button's progress."""
        self._hwnd_cache = self._hwnd()
        if IS_WIN and self._hwnd_cache and self._taskbar is None:
            self._taskbar = winchrome.TaskbarProgress(self._hwnd_cache)
            threading.Thread(target=self._taskbar_loop, daemon=True, name='taskbar-watch').start()

    def _taskbar_loop(self):
        tb = self._taskbar
        was_active, error_until = False, 0.0
        while not self._closed.wait(0.4):
            try:
                active, _, frac = self._queue.overall()
                if active:
                    tb.set(tb.NORMAL, frac)
                    was_active, error_until = True, 0.0
                    continue
                if was_active:
                    was_active = False
                    if self._queue.batch_failed():
                        error_until = time.time() + 8   # red for a moment, then back to plain
                if time.time() < error_until:
                    tb.set(tb.ERROR, 1.0)
                else:
                    tb.set(tb.NOPROGRESS)
            except Exception:
                pass
        tb.close()

    def _save_bounds(self):
        """On close (GUI thread): remember the window's size, position and maximized state."""
        hwnd = self._hwnd()
        restore = None
        try:
            rb = self._window.native.RestoreBounds
            restore = (rb.X, rb.Y, rb.X + rb.Width, rb.Y + rb.Height)
        except Exception:
            pass
        bounds = winchrome.read_bounds(hwnd, restore)
        if bounds:
            self._settings.update({'general': {'window': bounds}})

    def _on_idle(self):
        if not IS_WIN:
            return
        hwnd = self._hwnd()
        if not hwnd or ctypes.windll.user32.GetForegroundWindow() == hwnd:
            return

        class FLASHWINFO(ctypes.Structure):
            _fields_ = [('cbSize', ctypes.c_uint), ('hwnd', ctypes.c_void_p), ('dwFlags', ctypes.c_uint),
                        ('uCount', ctypes.c_uint), ('dwTimeout', ctypes.c_uint)]
        FLASHW_ALL, FLASHW_TIMERNOFG = 0x3, 0xC
        info = FLASHWINFO(ctypes.sizeof(FLASHWINFO), hwnd, FLASHW_ALL | FLASHW_TIMERNOFG, 0, 0)
        ctypes.windll.user32.FlashWindowEx(ctypes.byref(info))

    def _on_closing(self):
        if not self._queue.busy():
            return True
        msg = 'Files are still converting. Quit and cancel them?\n\nPartly written files are deleted.'
        if IS_WIN:
            MB_OKCANCEL, MB_ICONWARNING, IDOK = 0x1, 0x30, 1
            ok = ctypes.windll.user32.MessageBoxW(self._hwnd() or 0, msg, APP_TITLE,
                                                  MB_OKCANCEL | MB_ICONWARNING) == IDOK
        else:
            ok = True
        if not ok:
            return False
        self._queue.kill_all()
        return True

    def _shutdown(self):
        self._closed.set()
        self._compare.close()
        self._media.close()
