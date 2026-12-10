"""Native window polish on Windows, through ctypes only: title bar colors (DWM), taskbar
button progress (ITaskbarList3) and remembering the window's size and position.

Every call is wrapped so it quietly does nothing off Windows, on Windows 10 where the
attribute doesn't exist, or if anything else goes wrong.

DPI: pywebview 6 (WinForms) calls SetProcessDPIAware(), so the process is system-DPI aware
and its `_scale` is GetDpiForWindow / 96, the system scale. It takes create_window sizes in
logical px and truncates `logical * scale` to int. Bounds are saved as logical px with two
decimals (physical / scale) and, once the window exists, set to exactly round(logical * scale)
physical px, so a save/restore round trip is pixel-exact at any scale, and the window keeps
its logical size if the display scale changes between runs.
"""
from __future__ import annotations

import logging
import queue
import sys
import threading

log = logging.getLogger('converter.winchrome')
IS_WIN = sys.platform == 'win32'

DWMWA_USE_IMMERSIVE_DARK_MODE = 20      # 19 before Windows 10 20H1
DWMWA_BORDER_COLOR = 34                 # Windows 11
DWMWA_CAPTION_COLOR = 35
DWMWA_TEXT_COLOR = 36
DWMWA_SYSTEMBACKDROP_TYPE = 38
DWMSBT_NONE = 1
DWMWA_COLOR_DEFAULT = 0xFFFFFFFF

MONITOR_DEFAULTTONULL = 0
MONITOR_DEFAULTTOPRIMARY = 1
MONITOR_DEFAULTTONEAREST = 2


def windows_build() -> int:
    try:
        return sys.getwindowsversion().build if IS_WIN else 0
    except Exception:
        return 0


def is_win11() -> bool:
    return windows_build() >= 22000


def colorref(color: str) -> int:
    """'#rrggbb' (or 'rrggbb', or '#rgb') -> COLORREF 0x00BBGGRR."""
    h = str(color).strip().lstrip('#')
    if len(h) == 3:
        h = ''.join(c * 2 for c in h)
    if len(h) != 6:
        raise ValueError(f'not a #rrggbb color: {color!r}')
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (b << 16) | (g << 8) | r


# ── ctypes plumbing ────────────────────────────────────────────────────────

_api_cache = None


def _api():
    global _api_cache
    if _api_cache is None:
        import ctypes
        from ctypes import wintypes
        u32 = ctypes.WinDLL('user32', use_last_error=True)
        dwm = ctypes.WinDLL('dwmapi')
        dwm.DwmSetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
        dwm.DwmSetWindowAttribute.restype = ctypes.c_long
        u32.MonitorFromRect.argtypes = [ctypes.POINTER(wintypes.RECT), wintypes.DWORD]
        u32.MonitorFromRect.restype = wintypes.HMONITOR
        u32.MonitorFromPoint.argtypes = [wintypes.POINT, wintypes.DWORD]
        u32.MonitorFromPoint.restype = wintypes.HMONITOR
        u32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.c_void_p]
        u32.GetMonitorInfoW.restype = wintypes.BOOL
        u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        u32.GetWindowRect.restype = wintypes.BOOL
        u32.GetWindowPlacement.argtypes = [wintypes.HWND, ctypes.c_void_p]
        u32.GetWindowPlacement.restype = wintypes.BOOL
        u32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                                     ctypes.c_int, ctypes.c_int, wintypes.UINT]
        u32.SetWindowPos.restype = wintypes.BOOL
        u32.IsZoomed.argtypes = u32.IsIconic.argtypes = [wintypes.HWND]
        u32.GetDpiForWindow.argtypes = [wintypes.HWND]
        u32.GetDpiForWindow.restype = wintypes.UINT
        _api_cache = (ctypes, wintypes, u32, dwm)
    return _api_cache


def _dwm_set(hwnd: int, attr: int, value: int) -> bool:
    ctypes, wintypes, _, dwm = _api()
    v = ctypes.c_uint32(value & 0xFFFFFFFF)
    return dwm.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(v), ctypes.sizeof(v)) == 0


# ── title bar ──────────────────────────────────────────────────────────────

def set_chrome(hwnd: int | None, dark: bool, caption: str | None = None, text: str | None = None,
               border: str | None = None) -> bool:
    """Match the native title bar to the page: immersive dark mode everywhere it exists
    (Windows 10 20H1+ / 11), and on Windows 11 the caption, caption text and border colors.
    The border takes the caption color unless `border` is given. True if anything applied."""
    if not IS_WIN or not hwnd:
        return False
    applied = False
    try:
        build = windows_build()
        attr = DWMWA_USE_IMMERSIVE_DARK_MODE if build >= 19041 else 19
        if build >= 17763:
            applied |= _dwm_set(hwnd, attr, 1 if dark else 0)
        if build >= 22000:
            if caption:
                # pywebview turns on Mica in dark mode; a solid caption color reads cleaner.
                _dwm_set(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, DWMSBT_NONE)
                applied |= _dwm_set(hwnd, DWMWA_CAPTION_COLOR, colorref(caption))
            if text:
                applied |= _dwm_set(hwnd, DWMWA_TEXT_COLOR, colorref(text))
            edge = border or caption
            if edge:
                applied |= _dwm_set(hwnd, DWMWA_BORDER_COLOR, colorref(edge))
    except Exception as e:  # noqa: BLE001
        log.debug('set_chrome failed: %s', e)
    return applied


# ── taskbar progress ───────────────────────────────────────────────────────

class TaskbarProgress:
    """The taskbar button's progress bar, via ITaskbarList3.

    The COM object lives on its own thread (CoInitializeEx, apartment-threaded) and every
    call happens there; set() only queues the newest state, so callers never block."""
    NOPROGRESS, INDETERMINATE, NORMAL, ERROR, PAUSED = 0, 1, 2, 4, 8
    SCALE = 10_000

    CLSID_TaskbarList = '{56FDF344-FD6D-11d0-958A-006097C9A090}'
    IID_ITaskbarList3 = '{EA1AFB91-9E28-4B86-90E9-9E9F8A5EEFAF}'
    # vtable slots: IUnknown 0-2, ITaskbarList 3 HrInit .. 7, ITaskbarList2 8,
    # ITaskbarList3 9 SetProgressValue, 10 SetProgressState
    _RELEASE, _HRINIT, _SET_VALUE, _SET_STATE = 2, 3, 9, 10

    def __init__(self, hwnd: int):
        self.hwnd = hwnd
        self._q: queue.SimpleQueue = queue.SimpleQueue()
        self._last = None
        self._thread = None
        self.applied = None         # the last (state, value) the taskbar accepted, for diagnostics
        if IS_WIN and hwnd:
            self._thread = threading.Thread(target=self._loop, daemon=True, name='taskbar')
            self._thread.start()

    def set(self, state: int, fraction: float = 0.0):
        value = max(0, min(self.SCALE, round(fraction * self.SCALE)))
        item = (state, value if state in (self.NORMAL, self.ERROR, self.PAUSED) else 0)
        if self._thread and item != self._last:
            self._last = item
            self._q.put(item)

    def close(self):
        if self._thread:
            self._q.put(None)

    def _loop(self):
        try:
            import ctypes
            from ctypes import wintypes
            ole32 = ctypes.WinDLL('ole32')
            ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, wintypes.DWORD]
            ole32.CoCreateInstance.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD,
                                               ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
            ole32.CoCreateInstance.restype = ctypes.c_long
            ole32.CLSIDFromString.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p]
            ole32.CoInitializeEx(None, 0x2)     # COINIT_APARTMENTTHREADED

            class GUID(ctypes.Structure):
                _fields_ = [('d1', ctypes.c_uint32), ('d2', ctypes.c_uint16), ('d3', ctypes.c_uint16),
                            ('d4', ctypes.c_ubyte * 8)]
            clsid, iid = GUID(), GUID()
            ole32.CLSIDFromString(self.CLSID_TaskbarList, ctypes.byref(clsid))
            ole32.CLSIDFromString(self.IID_ITaskbarList3, ctypes.byref(iid))
            obj = ctypes.c_void_p()
            hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 0x1 | 0x4, ctypes.byref(iid), ctypes.byref(obj))
            if hr < 0 or not obj:
                log.debug('ITaskbarList3 unavailable: 0x%08x', hr & 0xFFFFFFFF)
                return
            vtbl = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents

            def method(slot, *argtypes):
                proto = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *argtypes)
                fn = proto(vtbl[slot])
                return lambda *a: fn(obj, *a)
            hr_init = method(self._HRINIT)
            set_value = method(self._SET_VALUE, wintypes.HWND, ctypes.c_ulonglong, ctypes.c_ulonglong)
            set_state = method(self._SET_STATE, wintypes.HWND, ctypes.c_int)
            release = method(self._RELEASE)
            hr_init()
            try:
                while True:
                    items = [self._q.get()]
                    while not self._q.empty():          # only the newest state matters
                        items.append(self._q.get())
                    item = None if None in items else items[-1]
                    if item is None:
                        set_state(self.hwnd, self.NOPROGRESS)
                        return
                    state, value = item
                    ok = set_state(self.hwnd, state) >= 0
                    if state in (self.NORMAL, self.ERROR, self.PAUSED):
                        ok = set_value(self.hwnd, value, self.SCALE) >= 0 and ok
                    self.applied = item if ok else None
                    if not ok:
                        self._last = None    # taskbar button not ready yet: resend next time
            finally:
                release()
        except Exception as e:  # noqa: BLE001
            log.debug('taskbar progress stopped: %s', e)


# ── window bounds ──────────────────────────────────────────────────────────

def ensure_dpi_aware():
    """The same awareness pywebview sets when it starts (system DPI aware). Done early so
    monitor checks before the window exists use the coordinates the window will use."""
    if IS_WIN:
        try:
            _api()[2].SetProcessDPIAware()
        except Exception:
            pass


def system_scale() -> float:
    if not IS_WIN:
        return 1.0
    try:
        return (_api()[2].GetDpiForSystem() or 96) / 96
    except Exception:
        return 1.0


def window_scale(hwnd: int) -> float:
    try:
        return (_api()[2].GetDpiForWindow(hwnd) or 96) / 96
    except Exception:
        return system_scale()


def _monitor_info(rect: tuple[int, int, int, int], flags: int):
    """(monitor rect, work area) of the monitor a physical (l, t, r, b) rect is on, each as
    (l, t, r, b); None when MonitorFromRect finds none (MONITOR_DEFAULTTONULL)."""
    ctypes, wintypes, u32, _ = _api()

    class MONITORINFO(ctypes.Structure):
        _fields_ = [('cbSize', wintypes.DWORD), ('rcMonitor', wintypes.RECT),
                    ('rcWork', wintypes.RECT), ('dwFlags', wintypes.DWORD)]
    r = wintypes.RECT(*rect)
    mon = u32.MonitorFromRect(ctypes.byref(r), flags)
    if not mon:
        return None
    mi = MONITORINFO()
    mi.cbSize = ctypes.sizeof(MONITORINFO)
    if not u32.GetMonitorInfoW(mon, ctypes.byref(mi)):
        return None
    m, w = mi.rcMonitor, mi.rcWork
    return (m.left, m.top, m.right, m.bottom), (w.left, w.top, w.right, w.bottom)


def _monitor_work_area(rect: tuple[int, int, int, int], flags: int = MONITOR_DEFAULTTONULL):
    info = _monitor_info(rect, flags)
    return info[1] if info else None


def plan_bounds(saved: dict | None, scale: float, work_area_of, default=(1220, 800), min_size=(960, 640)) -> dict:
    """Where the window opens. Pure: `work_area_of(rect, flags)` maps a physical rect to the
    work area (l, t, r, b) of its monitor, or None when it's on no monitor.

    Returns create_window keyword arguments in logical px (width, height, maybe x, y,
    maximized) plus 'exact': the physical (x, y, w, h) to set once the window exists, or None
    to let pywebview center it (only when the monitors can't be read)."""
    def phys(v):
        return int(round(v * scale))

    def fit(w, h, area):
        aw, ah = area[2] - area[0], area[3] - area[1]
        return max(min(w, aw), phys(min_size[0])), max(min(h, ah), phys(min_size[1]))

    s = saved or {}
    maximized = bool(s.get('maximized'))
    try:
        x, y, w, h = (float(s[k]) for k in ('x', 'y', 'width', 'height'))
        ok = w > 0 and h > 0
    except (KeyError, TypeError, ValueError):
        ok = False
    if ok:
        px, py, pw, ph = phys(x), phys(y), phys(w), phys(h)
        # The title bar has to be on a monitor, not just any corner of the window.
        strip = (px + phys(40), py, px + max(pw - phys(40), phys(41)), py + phys(32))
        area = work_area_of(strip, MONITOR_DEFAULTTONULL)
        if area:
            visible_w = min(strip[2], area[2]) - max(strip[0], area[0])
            visible_h = min(strip[3], area[3]) - max(strip[1], area[1])
            if visible_w >= phys(120) and visible_h >= phys(16):
                fw, fh = fit(pw, ph, area)
                if (fw, fh) != (pw, ph):     # shrunk to fit a smaller screen: keep it on it
                    px = min(max(px, area[0]), area[2] - fw)
                    py = min(max(py, area[1]), area[3] - fh)
                    pw, ph = fw, fh
                return _bounds_result(px, py, pw, ph, scale, maximized)
    # Default size, centered on the primary monitor's work area, shrunk if the screen is small
    # (a 1080p laptop at 150% has a 1280x672 logical work area). Placed explicitly: WinForms'
    # CenterScreen is skipped when the window is shown without activation (focus=False).
    area = work_area_of((0, 0, 1, 1), MONITOR_DEFAULTTOPRIMARY)
    pw, ph = phys(default[0]), phys(default[1])
    if area:
        fw, fh = fit(pw, ph, area)
        px = area[0] + (area[2] - area[0] - fw) // 2
        py = area[1] + (area[3] - area[1] - fh) // 2
        return _bounds_result(px, py, fw, fh, scale, maximized)
    return {'width': default[0], 'height': default[1], 'maximized': maximized, 'exact': None}


def _bounds_result(px, py, pw, ph, scale, maximized) -> dict:
    return {'x': int(round(px / scale)), 'y': int(round(py / scale)),
            'width': int(round(pw / scale)), 'height': int(round(ph / scale)),
            'maximized': maximized, 'exact': (px, py, pw, ph)}


def initial_bounds(saved: dict | None, default=(1220, 800), min_size=(960, 640)) -> dict:
    """plan_bounds() against the real monitors; the default size if anything fails."""
    if not IS_WIN:
        return {'width': default[0], 'height': default[1], 'maximized': False, 'exact': None}
    try:
        ensure_dpi_aware()
        return plan_bounds(saved, system_scale(), _monitor_work_area, default, min_size)
    except Exception as e:  # noqa: BLE001
        log.debug('initial_bounds failed: %s', e)
        return {'width': default[0], 'height': default[1], 'maximized': False, 'exact': None}


def apply_exact_bounds(hwnd: int, bounds: dict):
    """Before the first show: set the exact physical rect (pywebview truncates logical * scale)."""
    exact = bounds.get('exact')
    if not (IS_WIN and hwnd and exact):
        return
    try:
        SWP_NOZORDER, SWP_NOACTIVATE, SWP_NOOWNERZORDER = 0x4, 0x10, 0x200
        _api()[2].SetWindowPos(hwnd, None, *exact, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER)
    except Exception as e:  # noqa: BLE001
        log.debug('apply_exact_bounds failed: %s', e)


def to_logical(rect: tuple[int, int, int, int], scale: float, maximized: bool) -> dict:
    """Physical (left, top, right, bottom) -> what goes into settings['general']['window']."""
    l, t, r, b = rect
    return {'x': round(l / scale, 2), 'y': round(t / scale, 2), 'width': round((r - l) / scale, 2),
            'height': round((b - t) / scale, 2), 'maximized': bool(maximized)}


def read_bounds(hwnd: int, restore_rect: tuple[int, int, int, int] | None = None) -> dict | None:
    """The window's normal (restored) rect and maximized state, for saving on close.
    `restore_rect` is WinForms' RestoreBounds (physical, screen coordinates) as (l, t, r, b),
    used when the window is maximized or minimized."""
    if not (IS_WIN and hwnd):
        return None
    try:
        ctypes, wintypes, u32, _ = _api()

        class WINDOWPLACEMENT(ctypes.Structure):
            _fields_ = [('length', wintypes.UINT), ('flags', wintypes.UINT), ('showCmd', wintypes.UINT),
                        ('ptMinPosition', wintypes.POINT), ('ptMaxPosition', wintypes.POINT),
                        ('rcNormalPosition', wintypes.RECT)]
        zoomed, iconic = bool(u32.IsZoomed(hwnd)), bool(u32.IsIconic(hwnd))
        wp = WINDOWPLACEMENT()
        wp.length = ctypes.sizeof(WINDOWPLACEMENT)
        u32.GetWindowPlacement(hwnd, ctypes.byref(wp))
        WPF_RESTORETOMAXIMIZED = 0x2
        maximized = zoomed or (iconic and bool(wp.flags & WPF_RESTORETOMAXIMIZED))
        if not zoomed and not iconic:
            r = wintypes.RECT()
            u32.GetWindowRect(hwnd, ctypes.byref(r))
            rect = (r.left, r.top, r.right, r.bottom)
        elif restore_rect and restore_rect[2] > restore_rect[0]:
            rect = tuple(restore_rect)
        else:
            # rcNormalPosition is in workspace coordinates (relative to the work area);
            # shift it by the work area's offset on that monitor.
            n = wp.rcNormalPosition
            rect = (n.left, n.top, n.right, n.bottom)
            info = _monitor_info(rect, MONITOR_DEFAULTTONEAREST)
            if info:
                (ml, mt, _, _), (wl, wt, _, _) = info
                dx, dy = wl - ml, wt - mt
                rect = (rect[0] + dx, rect[1] + dy, rect[2] + dx, rect[3] + dy)
        if rect[2] - rect[0] < 50 or rect[3] - rect[1] < 50:
            return None
        return to_logical(rect, window_scale(hwnd), maximized)
    except Exception as e:  # noqa: BLE001
        log.debug('read_bounds failed: %s', e)
        return None

