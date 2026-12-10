"""Put files on the Windows clipboard, the way Explorer's Copy does, so Ctrl+V pastes the
file itself into Discord, Explorer, mail and so on."""
from __future__ import annotations

import os
import struct
import sys
import time

CF_HDROP = 15
GMEM_MOVEABLE = 0x0002
DROPEFFECT_COPY = 1
DROPFILES_SIZE = 20   # DWORD pFiles; POINT pt (2 x LONG); BOOL fNC; BOOL fWide


def dropfiles_payload(paths: list[str]) -> bytes:
    """CF_HDROP data: a DROPFILES header, then each absolute path as UTF-16LE with a NUL,
    then one more NUL that ends the list."""
    if not paths:
        raise ValueError('no files')
    clean = []
    for p in paths:
        if not p or '\0' in p:
            raise ValueError(f'bad path: {p!r}')
        clean.append(os.path.normpath(os.path.abspath(p)))
    header = struct.pack('<IiiII', DROPFILES_SIZE, 0, 0, 0, 1)   # fWide = 1: UTF-16 names
    names = ''.join(p + '\0' for p in clean) + '\0'
    return header + names.encode('utf-16-le')


def drop_effect_payload(effect: int = DROPEFFECT_COPY) -> bytes:
    """"Preferred DropEffect" data: a DWORD, so Explorer pastes a copy instead of moving."""
    return struct.pack('<I', effect)


def _api():
    import ctypes
    from ctypes import wintypes
    # Private DLL handles, so these prototypes don't leak into pywebview's use of windll.
    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    u32 = ctypes.WinDLL('user32', use_last_error=True)
    k32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    k32.GlobalAlloc.restype = ctypes.c_void_p
    k32.GlobalLock.argtypes = [ctypes.c_void_p]
    k32.GlobalLock.restype = ctypes.c_void_p
    k32.GlobalUnlock.argtypes = [ctypes.c_void_p]
    k32.GlobalUnlock.restype = wintypes.BOOL
    k32.GlobalFree.argtypes = [ctypes.c_void_p]
    k32.GlobalFree.restype = ctypes.c_void_p
    u32.OpenClipboard.argtypes = [wintypes.HWND]
    u32.OpenClipboard.restype = wintypes.BOOL
    u32.CloseClipboard.restype = wintypes.BOOL
    u32.EmptyClipboard.restype = wintypes.BOOL
    u32.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
    u32.SetClipboardData.restype = ctypes.c_void_p
    u32.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
    u32.RegisterClipboardFormatW.restype = wintypes.UINT
    return ctypes, k32, u32


def _global(ctypes, k32, data: bytes):
    h = k32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    if not h:
        return None
    ptr = k32.GlobalLock(h)
    if not ptr:
        k32.GlobalFree(h)
        return None
    ctypes.memmove(ptr, data, len(data))
    k32.GlobalUnlock(h)
    return h


def copy_files(paths: list[str], hwnd: int | None = None, tries: int = 10) -> bool:
    """Replace the clipboard with these files. False if another program holds the clipboard
    or anything fails; never raises."""
    if sys.platform != 'win32':
        return False
    try:
        drop = dropfiles_payload(paths)
        ctypes, k32, u32 = _api()
    except Exception:
        return False
    for _ in range(tries):   # another app may have it open for a moment
        if u32.OpenClipboard(hwnd or None):
            break
        time.sleep(0.03)
    else:
        return False
    try:
        if not u32.EmptyClipboard():
            return False
        h = _global(ctypes, k32, drop)
        if not h:
            return False
        if not u32.SetClipboardData(CF_HDROP, h):
            k32.GlobalFree(h)      # still ours: the clipboard only owns it on success
            return False
        fmt = u32.RegisterClipboardFormatW('Preferred DropEffect')
        if fmt:
            h2 = _global(ctypes, k32, drop_effect_payload())
            if h2 and not u32.SetClipboardData(fmt, h2):
                k32.GlobalFree(h2)
        return True
    except Exception:
        return False
    finally:
        u32.CloseClipboard()
