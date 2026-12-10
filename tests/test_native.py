"""Pure checks for the Windows glue: clipboard payload, title bar colors, window bounds,
compare frame picking and the media server routes. Never touches the real clipboard,
window or monitors.   .venv\\Scripts\\python -m unittest tests.test_native"""
import ctypes
import os
import shutil
import struct
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from converter import clipboard, compare, winchrome  # noqa: E402
from converter.mediaserver import MediaServer  # noqa: E402


class DropFilesTests(unittest.TestCase):
    def test_header_layout(self):
        class DROPFILES(ctypes.Structure):
            _fields_ = [('pFiles', ctypes.c_uint32), ('x', ctypes.c_int32), ('y', ctypes.c_int32),
                        ('fNC', ctypes.c_int32), ('fWide', ctypes.c_int32)]
        self.assertEqual(ctypes.sizeof(DROPFILES), clipboard.DROPFILES_SIZE)
        data = clipboard.dropfiles_payload([r'C:\a.mp4'])
        df = DROPFILES.from_buffer_copy(data[:20])
        self.assertEqual((df.pFiles, df.x, df.y, df.fNC, df.fWide), (20, 0, 0, 0, 1))

    def test_paths_are_utf16_and_double_nul_terminated(self):
        paths = [r'C:\clips\a.mp4', r'D:\음악\Lumen Park - Night Drive\03 밤의 끝.opus']
        data = clipboard.dropfiles_payload(paths)
        body = data[20:]
        self.assertTrue(body.endswith(b'\0\0\0\0'))
        self.assertEqual(body.decode('utf-16-le'), paths[0] + '\0' + paths[1] + '\0\0')

    def test_relative_paths_become_absolute(self):
        body = clipboard.dropfiles_payload(['x/y.gif'])[20:].decode('utf-16-le')
        self.assertEqual(body, os.path.normpath(os.path.abspath('x/y.gif')) + '\0\0')

    def test_bad_input(self):
        with self.assertRaises(ValueError):
            clipboard.dropfiles_payload([])
        with self.assertRaises(ValueError):
            clipboard.dropfiles_payload(['a\0b'])

    def test_drop_effect_is_copy(self):
        self.assertEqual(clipboard.drop_effect_payload(), struct.pack('<I', 1))


class ColorTests(unittest.TestCase):
    def test_colorref_is_bgr(self):
        self.assertEqual(winchrome.colorref('#16191f'), 0x001F1916)
        self.assertEqual(winchrome.colorref('eceef2'), 0x00F2EEEC)
        self.assertEqual(winchrome.colorref('#abc'), 0x00CCBBAA)

    def test_bad_colors_raise(self):
        for bad in ('', '#12345', 'red', '#gggggg'):
            with self.assertRaises(ValueError):
                winchrome.colorref(bad)

    def test_set_chrome_without_window_is_a_no_op(self):
        self.assertFalse(winchrome.set_chrome(None, True, '#000000', '#ffffff'))
        self.assertFalse(winchrome.set_chrome(0, False))


def monitors(*rects, work=None):
    """A fake MonitorFromRect + GetMonitorInfo over physical monitor rects (first = primary)."""
    works = work or rects

    def area_of(r, flags):
        best, best_area = None, 0
        for i, m in enumerate(rects):
            w = min(r[2], m[2]) - max(r[0], m[0])
            h = min(r[3], m[3]) - max(r[1], m[1])
            if w > 0 and h > 0 and w * h > best_area:
                best, best_area = i, w * h
        if best is None:
            if flags == winchrome.MONITOR_DEFAULTTOPRIMARY:
                best = 0
            else:
                return None
        return works[best]
    return area_of


class BoundsTests(unittest.TestCase):
    one = staticmethod(monitors((0, 0, 2560, 1440), work=[(0, 0, 2560, 1392)]))
    CENTERED = (670, 296, 1220, 800)     # (2560 - 1220) / 2, (1392 - 800) / 2

    def test_saved_bounds_on_screen_are_used(self):
        b = winchrome.plan_bounds({'x': 100, 'y': 80, 'width': 1300, 'height': 850, 'maximized': False},
                                  1.0, self.one)
        self.assertEqual(b['exact'], (100, 80, 1300, 850))
        self.assertEqual((b['x'], b['y'], b['width'], b['height']), (100, 80, 1300, 850))

    def test_unplugged_monitor_falls_back_to_default(self):
        saved = {'x': 3000, 'y': 100, 'width': 1220, 'height': 800, 'maximized': True}
        b = winchrome.plan_bounds(saved, 1.0, self.one)
        self.assertEqual(b['exact'], self.CENTERED)
        self.assertEqual((b['width'], b['height']), (1220, 800))
        self.assertTrue(b['maximized'])

    def test_title_bar_must_be_reachable(self):
        # Only the bottom of the window is on screen: the title bar is above the top edge.
        b = winchrome.plan_bounds({'x': 100, 'y': -700, 'width': 1220, 'height': 800}, 1.0, self.one)
        self.assertEqual(b['exact'], self.CENTERED)
        # Just a sliver of title bar at the right edge is not enough either.
        b = winchrome.plan_bounds({'x': 2500, 'y': 100, 'width': 1220, 'height': 800}, 1.0, self.one)
        self.assertEqual(b['exact'], self.CENTERED)

    def test_second_monitor_left_of_primary(self):
        two = monitors((0, 0, 1920, 1080), (-2560, 0, 0, 1440))
        b = winchrome.plan_bounds({'x': -2000, 'y': 50, 'width': 1220, 'height': 800}, 1.0, two)
        self.assertEqual(b['exact'], (-2000, 50, 1220, 800))

    def test_too_big_for_a_smaller_screen_is_shrunk_onto_it(self):
        small = monitors((0, 0, 1366, 768), work=[(0, 0, 1366, 728)])
        b = winchrome.plan_bounds({'x': 50, 'y': 20, 'width': 1600, 'height': 1000}, 1.0, small)
        x, y, w, h = b['exact']
        self.assertEqual((w, h), (1366, 728))
        self.assertTrue(0 <= x and x + w <= 1366 and 0 <= y and y + h <= 728)

    def test_default_fits_a_1080p_laptop_at_150_percent(self):
        laptop = monitors((0, 0, 1920, 1080), work=[(0, 0, 1920, 1032)])
        b = winchrome.plan_bounds(None, 1.5, laptop)
        x, y, w, h = b['exact']
        self.assertEqual(w, 1830)
        self.assertLessEqual(h, 1032)
        self.assertGreaterEqual(b['height'], 640)
        self.assertGreaterEqual(y, 0)

    def test_default_is_centered_on_the_primary_work_area(self):
        # Explicitly: WinForms' CenterScreen doesn't apply to a window shown without focus.
        b = winchrome.plan_bounds(None, 1.0, self.one)
        self.assertEqual(b['exact'], self.CENTERED)
        self.assertEqual((b['x'], b['y'], b['width'], b['height']), self.CENTERED)
        b = winchrome.plan_bounds(None, 1.0, lambda r, f: None)     # monitors unreadable
        self.assertEqual((b['width'], b['height'], b['exact']), (1220, 800, None))

    def test_round_trip_is_pixel_exact_at_fractional_scales(self):
        big = monitors((-4000, -2000, 8000, 4000))
        for scale in (1.0, 1.25, 1.5, 1.75, 2.25):
            w, h = int(1301 * scale) + 1, int(853 * scale) + 1      # odd physical sizes
            for rect in ((101, 57, 101 + w, 57 + h), (-1203, 33, -1203 + w, 33 + h)):
                saved = winchrome.to_logical(rect, scale, False)
                b = winchrome.plan_bounds(saved, scale, big)
                l, t, r, bt = rect
                self.assertEqual(b['exact'], (l, t, r - l, bt - t), (scale, rect, saved))

    def test_garbage_settings_fall_back(self):
        for saved in ({'x': 'a'}, {'x': None, 'y': None, 'width': None, 'height': None}, {}, None,
                      {'x': 0, 'y': 0, 'width': 0, 'height': 0}):
            b = winchrome.plan_bounds(saved, 1.0, self.one)
            self.assertEqual((b['width'], b['height']), (1220, 800))


class FramePickTests(unittest.TestCase):
    times = [0.0, 1 / 30, 2 / 30, 3 / 30, 4 / 30]

    def test_displayed_at(self):
        self.assertEqual(compare.displayed_at(self.times, 0.0), 0)
        self.assertEqual(compare.displayed_at(self.times, 0.05), 1)
        self.assertEqual(compare.displayed_at(self.times, 2 / 30), 2)      # exactly on a frame
        self.assertEqual(compare.displayed_at(self.times, 2 / 30 - 1e-6), 2)  # float noise
        self.assertEqual(compare.displayed_at(self.times, -1), 0)
        self.assertEqual(compare.displayed_at(self.times, 99), 4)

    def test_last_before(self):
        self.assertEqual(compare.last_before(self.times, 0.04), 1)
        self.assertEqual(compare.last_before(self.times, 2 / 30), 1)          # strictly before
        self.assertEqual(compare.last_before(self.times, 2 / 30 + 1e-9), 1)   # float noise
        self.assertEqual(compare.last_before(self.times, -3), 0)
        self.assertEqual(compare.last_before(self.times, 3), 4)
        # 30 -> 10 fps: output frame k comes from source frame 3k+1, the last one before
        # the middle of the output frame, (k + 0.5) / 10.
        src = [i / 30 for i in range(30)]
        for k in range(9):
            self.assertEqual(compare.last_before(src, k / 10 + 0.05), 3 * k + 1)

    def test_first_from(self):
        self.assertEqual(compare.first_from(self.times, 0.04), 2)
        self.assertEqual(compare.first_from(self.times, 1 / 30), 1)
        self.assertEqual(compare.first_from(self.times, 5), 4)

    def test_size_target(self):
        self.assertEqual(compare.size_target('video', {'mode': 'size', 'target_mb': 25}), 25_000_000)
        self.assertIsNone(compare.size_target('video', {'mode': 'quality', 'target_mb': 25}))
        self.assertEqual(compare.size_target('gif', {'limit_on': True, 'limit_mb': 9.5}), 9_500_000)
        self.assertIsNone(compare.size_target('gif', {'limit_on': False, 'limit_mb': 10}))
        self.assertIsNone(compare.size_target('audio', {'opus_kbps': 128}))
        self.assertIsNone(compare.size_target('video', None))

    def test_seek_point_lands_between_frames(self):
        self.assertAlmostEqual(compare.seek_point(2 / 30, 1 / 30), 1.5 / 30)
        self.assertLess(compare.seek_point(0.5, None), 0.5)

    def test_grid(self):
        g = compare.grid(0.0, 60, 1.0, 1.1)
        self.assertTrue(any(abs(t - 1.0) < 1e-9 for t in g))
        self.assertGreaterEqual(g[-1], 1.1)
        self.assertEqual(compare.grid(2.0, None, 1.0, 3.0), [2.0])

    def test_labels_and_playability(self):
        self.assertEqual(compare._label({'kind': 'video', 'vcodec': 'hevc'}, 'a.mp4', False), 'HEVC')
        self.assertEqual(compare._label({'kind': 'image'}, 'a.webp', False), 'WebP')
        self.assertEqual(compare._label({'kind': 'gif'}, 'a.gif', False), 'GIF')
        self.assertEqual(compare._label({'acodec': 'opus'}, 'a.opus', True), 'Opus')
        self.assertEqual(compare._label({'acodec': 'pcm_s24le'}, 'a.wav', True), 'WAV')
        self.assertEqual(compare._label({'acodec': 'dsd_lsbf_planar'}, 'a.dsf', True), 'DSD')
        self.assertTrue(compare.audio_playable('a.flac', 'flac'))
        self.assertTrue(compare.audio_playable('a.m4a', 'aac'))
        for path, codec in (('a.m4a', 'alac'), ('a.ape', 'ape'), ('a.wv', 'wavpack'), ('a.dsf', 'dsd_lsbf_planar'),
                            ('a.wma', 'wmav2'), ('a.mka', 'flac'), ('a.aiff', 'pcm_s16be')):
            self.assertFalse(compare.audio_playable(path, codec), path)

    def test_lru_evicts_oldest_by_size(self):
        lru = compare._LRU(100)
        lru.put('a', (b'x' * 20, 'p'))
        lru.put('b', (b'x' * 20, 'p'))
        lru.get('a')
        for k in 'cdef':
            lru.put(k, (b'x' * 20, 'p'))
        self.assertIsNone(lru.get('b'))
        self.assertIsNotNone(lru.get('a'))


class FakeBackend:
    def __init__(self, path):
        self.path = path

    def media_path(self, job_id, which):
        return self.path if job_id == 'j1' and which in ('src', 'out') else None

    def frame(self, job_id, side, t, h=None):
        if job_id != 'j1':
            return None
        return (f'{side}@{t}' + (f'h{h}' if h else '')).encode(), 'image/png', {'X-Frame-Time': f'{t:.6f}'}


class MediaServerTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix='conv-media-'))
        self.file = self.dir / 'clip.mp4'
        self.file.write_bytes(bytes(range(256)) * 4)
        self.srv = MediaServer(FakeBackend(str(self.file)))

    def tearDown(self):
        self.srv.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def get(self, url, headers=None):
        req = urllib.request.Request(url, headers=headers or {})
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, dict(r.headers), r.read()

    def test_source_output_and_range(self):
        status, h, body = self.get(self.srv.media_url('j1'))
        self.assertEqual((status, len(body), h['Content-Type']), (200, 1024, 'video/mp4'))
        self.assertEqual(h['Access-Control-Allow-Origin'], '*')
        status, h, body = self.get(self.srv.media_url('j1', 'out'), {'Range': 'bytes=10-19'})
        self.assertEqual((status, body, h['Content-Range']), (206, bytes(range(10, 20)), 'bytes 10-19/1024'))
        status, h, body = self.get(self.srv.media_url('j1'), {'Range': 'bytes=-24'})
        self.assertEqual((status, len(body), h['Content-Range']), (206, 24, 'bytes 1000-1023/1024'))

    def test_malformed_range_is_ignored_not_half_applied(self):
        status, h, body = self.get(self.srv.media_url('j1'), {'Range': 'bytes=10-x'})
        self.assertEqual((status, len(body), h['Content-Length']), (200, 1024, '1024'))
        self.assertNotIn('Content-Range', h)

    def test_range_past_the_end_is_416(self):
        with self.assertRaises(urllib.error.HTTPError) as cm:
            self.get(self.srv.media_url('j1'), {'Range': 'bytes=5000-'})
        cm.exception.close()
        self.assertEqual(cm.exception.code, 416)

    def test_frame_route_passes_time_and_headers(self):
        status, h, body = self.get(self.srv.frame_url('j1', 'src', 'abc') + '?t=1.25')
        self.assertEqual((status, body, h['Content-Type']), (200, b'src@1.25', 'image/png'))
        self.assertEqual(h['X-Frame-Time'], '1.250000')
        self.assertIn('X-Frame-Time', h['Access-Control-Expose-Headers'])
        status, _, body = self.get(self.srv.frame_url('j1', 'out', 'abc') + '?t=2&h=80')
        self.assertEqual((status, body), (200, b'out@2.0h80'))
        status, _, body = self.get(self.srv.frame_url('j1', 'out', 'abc') + '?t=2&h=big')
        self.assertEqual((status, body), (200, b'out@2.0'))

    def test_wrong_token_unknown_job_and_bad_routes_are_404(self):
        bad = [self.srv.media_url('j1').replace(self.srv.token, 'nope'), self.srv.media_url('j2'),
               self.srv.media_url('j1', 'src.flac'), self.srv.media_url('j1') + '/../../etc',
               self.srv.frame_url('j1', 'both', 'v'), f'http://127.0.0.1:{self.srv.port}/']
        for url in bad:
            with self.assertRaises(urllib.error.HTTPError, msg=url) as cm:
                self.get(url)
            cm.exception.close()
            self.assertEqual(cm.exception.code, 404, url)


if __name__ == '__main__':
    unittest.main()


class OpenPathTests(unittest.TestCase):
    """api.open_path: a file type with no app opens Windows' "Open with" dialog instead of failing silently."""

    def setUp(self):
        from converter import api as api_mod
        self.api_mod = api_mod
        fd, self.path = tempfile.mkstemp(suffix='.opus')
        os.close(fd)

    def tearDown(self):
        os.unlink(self.path)

    @unittest.skipUnless(os.name == 'nt', 'Windows only')
    def test_no_associated_app_falls_back_to_open_with(self):
        with mock.patch.object(self.api_mod.os, 'startfile', side_effect=OSError('No application is associated'),
                               create=True), \
             mock.patch.object(self.api_mod.subprocess, 'Popen') as popen:
            self.assertTrue(self.api_mod.Api.open_path(None, self.path))
        self.assertEqual(popen.call_args[0][0][:2], ['rundll32.exe', 'shell32.dll,OpenAs_RunDLL'])

    def test_missing_file_is_false(self):
        self.assertFalse(self.api_mod.Api.open_path(None, self.path + '.gone'))
        self.assertFalse(self.api_mod.Api.reveal(None, self.path + '.gone'))
