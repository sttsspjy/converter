"""Compare against real encodes: every source frame carries its own index as a barcode, so
"both sides show the same moment" is checked exactly, through trims, frame-rate caps, GIF and
animated WebP outputs. Also audio A/B and animated WebP input.

    .venv\\Scripts\\python -m unittest tests.test_compare -v

Needs ffmpeg/ffprobe and opusenc, like tests/test_pipeline.py.
"""
from __future__ import annotations

import io
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from PIL import Image  # noqa: E402

from converter import settings as settings_mod  # noqa: E402
from converter.compare import Compare  # noqa: E402
from converter.jobs import Queue  # noqa: E402
from converter.mediaserver import MediaServer  # noqa: E402
from converter.probe import probe  # noqa: E402
from converter.tools import TOOLS  # noqa: E402

# 8 bars of 40 px: bar i is white when bit i of the frame number is set.
BARS = "geq=lum='255*gt(bitand(N,pow(2,floor(X/40))),0)':cb=128:cr=128"


def ff(*args):
    subprocess.run([TOOLS.ffmpeg, '-hide_banner', '-v', 'error', '-y', *args], check=True)


def index_of(png: bytes) -> int:
    im = Image.open(io.BytesIO(png)).convert('L')
    w, h = im.size
    k = w / 320
    return sum((im.getpixel((int((40 * i + 20) * k), h // 2)) > 128) << i for i in range(8))


class FakeSettings(settings_mod.Settings):
    def __init__(self):
        self.path = Path(tempfile.gettempdir()) / 'converter-test-unused.json'
        self._lock = threading.Lock()
        self.data = settings_mod._merge(settings_mod.DEFAULTS, {})

    def _save(self):
        pass


class CompareTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        TOOLS.detect_hw()
        cls.dir = Path(tempfile.mkdtemp(prefix='conv-compare-'))
        d = cls.dir
        ff('-f', 'lavfi', '-i', f'color=c=gray:s=320x240:r=30:d=8,{BARS}', '-f', 'lavfi', '-i', 'sine=f=330:d=8',
           '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', str(d / 'bars.mp4'))
        ff('-f', 'lavfi', '-i', 'testsrc2=s=300x300:d=1', '-frames:v', '1', str(d / 'cover.png'))
        ff('-f', 'lavfi', '-i', 'sine=f=440:d=6', '-i', str(d / 'cover.png'), '-map', '0', '-map', '1',
           '-c:a', 'flac', '-c:v', 'copy', '-disposition:v', 'attached_pic', '-metadata', 'title=노래',
           str(d / 'song.flac'))
        ff('-f', 'lavfi', '-i', 'sine=f=220:d=5', '-c:a', 'wavpack', str(d / 'song.wv'))
        ff('-f', 'lavfi', '-i', f'color=c=gray:s=320x240:r=10:d=2,{BARS}', '-c:v', 'libwebp_anim', '-lossless', '1',
           '-loop', '0', str(d / 'sticker.webp'))
        ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=1', '-frames:v', '1', str(d / 'still.png'))
        # A keyframe every second, then: a stream-copy cut between keyframes (MP4 edit list
        # whose leading packets are flagged discard) and an MPEG-TS copy (no seek index).
        ff('-f', 'lavfi', '-i', f'color=c=gray:s=320x240:r=30:d=8,{BARS}', '-c:v', 'libx264', '-g', '30',
           '-crf', '16', '-pix_fmt', 'yuv420p', str(d / 'g30.mp4'))
        ff('-ss', '1.5', '-i', str(d / 'g30.mp4'), '-c', 'copy', str(d / 'cut.mp4'))
        ff('-i', str(d / 'g30.mp4'), '-c', 'copy', '-f', 'mpegts', str(d / 'g30.ts'))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def setUp(self):
        self.settings = FakeSettings()
        self.q = Queue(self.settings)
        self.cmp = Compare(self.q.get)
        self.srv = MediaServer(self.cmp)
        self.cmp.urls = self.srv

    def tearDown(self):
        self.srv.close()
        self.cmp.close()

    def run_job(self, path, patch, task=None, trim=None):
        self.settings.data = settings_mod._merge(self.settings.data, patch)
        self.settings.data = settings_mod._merge(self.settings.data, {
            'output': {'mode': 'folder', 'folder': str(self.dir / f'out-{time.time_ns()}')}})
        self.q.add_paths([str(path)])
        deadline = time.time() + 30
        while any(j.status == 'probing' for j in self.q.jobs.values()):
            self.assertLess(time.time(), deadline)
            time.sleep(0.05)
        job = list(self.q.jobs.values())[-1]
        if task:
            self.q.set_task(job.id, task)
        if trim:
            self.q.set_trim(job.id, *trim)
        self.q.start([job.id])
        deadline = time.time() + 180
        while self.q.busy():
            self.assertLess(time.time(), deadline)
            time.sleep(0.1)
        self.assertEqual(job.status, 'done', f'{job.error}\n{job.log}')
        return job

    def frame(self, job, side, t):
        res = self.cmp.frame(job.id, side, t)
        self.assertIsNotNone(res, f'{side} @ {t}')
        return res

    def assert_aligned(self, job, times, expect=None):
        for t in times:
            out_png, mime, hdr = self.frame(job, 'out', t)
            src_png, _, _ = self.frame(job, 'src', t)
            self.assertEqual(mime, 'image/png')
            a, b = index_of(src_png), index_of(out_png)
            self.assertEqual(a, b, f'source frame {a} vs output frame {b} at t={t}')
            if expect:
                self.assertEqual(b, expect(t), f't={t}')

    def test_trimmed_video_lines_up(self):
        job = self.run_job(self.dir / 'bars.mp4', {'video': {'codec': 'h264', 'encoder': 'cpu', 'speed': 'fast'}},
                           trim=(2.0, 5.0))
        info = self.cmp.info(job.id)
        self.assertEqual((info['mode'], info['still'], info['offset']), ('visual', False, 2.0))
        self.assertIsNone(info['target'])      # "Keep the look": no size target
        self.assertAlmostEqual(info['duration'], 3.0, delta=0.1)
        self.assertEqual((info['src']['width'], info['out']['height']), (320, 240))
        self.assertEqual(info['out']['label'], 'H.264')
        self.assertAlmostEqual(info['fps'], 30, delta=0.1)
        self.assertTrue(info['src']['frame'].startswith('http://127.0.0.1:'))
        self.assertEqual(info['src']['size'], (self.dir / 'bars.mp4').stat().st_size)
        self.assertEqual(info['out']['size'], Path(job.out).stat().st_size)
        self.assert_aligned(job, [0, 0.5, 1.234, 2 / 30, 2.95], expect=lambda t: 60 + int(t * 30 + 1e-6))

    def test_off_grid_trim_and_frame_rate_cap(self):
        job = self.run_job(self.dir / 'bars.mp4', {'video': {'codec': 'h264', 'encoder': 'cpu', 'speed': 'fast',
                                                             'fps': 15}}, trim=(1.01, 4.0))
        self.assert_aligned(job, [0, 0.4, 1.0, 1.55, 2.5])

    def test_stream_copy_cut_source_lines_up(self):
        # cut.mp4 shows frame 45 first; the 15 packets before it are only decoded for reference.
        job = self.run_job(self.dir / 'cut.mp4', {'video': {'codec': 'h264', 'encoder': 'cpu', 'speed': 'fast'}})
        self.assert_aligned(job, [0, 0.5, 1.0, 2.0], expect=lambda t: 45 + int(t * 30 + 1e-6))

    def test_transport_stream_source_lines_up(self):
        job = self.run_job(self.dir / 'g30.ts', {'video': {'codec': 'h264', 'encoder': 'cpu', 'speed': 'fast'}})
        self.assert_aligned(job, [0, 1 / 30, 0.5, 1.234, 2.9, 6.0], expect=lambda t: int(t * 30 + 1e-6))

    def test_trimmed_transport_stream_starts_on_the_trim_point(self):
        # Seeking in an unindexed container can land late; the encode used to start 4 frames after
        # the trim point (and compare then lined up the wrong frames).
        job = self.run_job(self.dir / 'g30.ts', {'video': {'codec': 'h264', 'encoder': 'cpu', 'speed': 'fast'}},
                           trim=(2.0, 5.0))
        self.assert_aligned(job, [0, 0.5, 1.234, 2.9], expect=lambda t: int((t + 2.0) * 30 + 1e-6))

    def test_output_replaced_after_finishing_is_not_compared(self):
        job = self.run_job(self.dir / 'still.png', {'image': {'format': 'webp', 'max_side': 320}})
        self.assertIsNotNone(self.cmp.info(job.id))
        # e.g. a later job with conflict = overwrite wrote the same name
        shutil.copyfile(self.dir / 'still.png', job.out)
        self.assertIsNone(self.cmp.info(job.id))
        self.assertIsNone(self.cmp.media_path(job.id, 'out'))
        self.assertIsNone(self.cmp.frame(job.id, 'out', 0))

    def test_video_to_gif_lines_up(self):
        job = self.run_job(self.dir / 'bars.mp4', {'gif': {'format': 'gif', 'fps': 10, 'max_side': 0}},
                           task='gif', trim=(1.0, 3.0))
        info = self.cmp.info(job.id)
        self.assertEqual(info['out']['label'], 'GIF')
        self.assertAlmostEqual(info['fps'], 10, delta=0.5)
        self.assert_aligned(job, [0, 0.35, 1.0, 1.9])

    def test_frames_over_http(self):
        job = self.run_job(self.dir / 'bars.mp4', {'video': {'codec': 'h264', 'encoder': 'cpu', 'speed': 'fast'}})
        info = self.cmp.info(job.id)
        with urllib.request.urlopen(info['out']['frame'] + '?t=4', timeout=30) as r:
            self.assertEqual(r.headers['Content-Type'], 'image/png')
            self.assertEqual(index_of(r.read()), 120)
            self.assertAlmostEqual(float(r.headers['X-Frame-Time']), 4.0, delta=0.001)
        # h= asks for a small frame (filmstrip thumbnails): same moment, that height.
        for side in ('src', 'out'):
            with urllib.request.urlopen(info[side]['frame'] + '?t=4&h=60', timeout=30) as r:
                png = r.read()
                self.assertEqual(Image.open(io.BytesIO(png)).size[1], 60)
                self.assertEqual(index_of(png), 120)
        with urllib.request.urlopen(info['out']['url'], timeout=30) as r:
            self.assertEqual(len(r.read()), Path(job.out).stat().st_size)

    def test_still_image(self):
        job = self.run_job(self.dir / 'still.png', {'image': {'format': 'webp', 'max_side': 320}})
        info = self.cmp.info(job.id)
        self.assertTrue(info['still'])
        self.assertEqual((info['src']['width'], info['out']['width']), (640, 320))
        self.assertEqual((info['src']['label'], info['out']['label']), ('PNG', 'WebP'))
        for side, w in (('src', 640), ('out', 320)):
            png, mime, _ = self.frame(job, side, 3.0)
            self.assertEqual(Image.open(io.BytesIO(png)).size[0], w)

    def test_animated_webp_input_keeps_its_animation(self):
        info = probe(str(self.dir / 'sticker.webp'))
        self.assertEqual((info['kind'], info['width'], info['height'], info.get('animated')), ('image', 320, 240, True))
        self.assertAlmostEqual(info['duration'], 2.0, delta=0.01)
        job = self.run_job(self.dir / 'sticker.webp', {'image': {'format': 'webp', 'quality': 90, 'max_side': 0}})
        with Image.open(job.out) as im:
            self.assertEqual(im.n_frames, 20)
        self.assertFalse(self.cmp.info(job.id)['still'])
        self.assert_aligned(job, [0, 0.55, 1.95], expect=lambda t: int(t * 10 + 1e-6))

    def test_audio_ab(self):
        job = self.run_job(self.dir / 'song.flac', {'audio': {'format': 'opus', 'opus_kbps': 96}})
        info = self.cmp.info(job.id)
        self.assertEqual(info['mode'], 'audio')
        self.assertEqual((info['src']['label'], info['out']['label']), ('FLAC', 'Opus'))
        self.assertFalse(info['src']['transcoded'])
        self.assertAlmostEqual(info['duration'], 6.0, delta=0.1)
        self.assertIsNone(info['src']['width'])
        cover, mime, _ = self.frame(job, 'out', 0)
        self.assertIn(mime, ('image/png', 'image/jpeg'))
        self.assertEqual(Image.open(io.BytesIO(cover)).size, (300, 300))

    def test_audio_ab_decodes_what_webview_cant_play(self):
        job = self.run_job(self.dir / 'song.wv', {'audio': {'format': 'opus'}})
        info = self.cmp.info(job.id)
        self.assertTrue(info['src']['transcoded'])
        self.assertEqual(info['src']['label'], 'WavPack')
        self.assertTrue(info['src']['url'].endswith('/src.flac'))
        self.assertIsNone(info['src']['frame'])
        with urllib.request.urlopen(info['src']['url'], timeout=60) as r:
            data = r.read()
            self.assertEqual(r.headers['Content-Type'], 'audio/flac')
        self.assertEqual(data[:4], b'fLaC')
        decoded = self.cmp.media_path(job.id, 'src.flac')
        self.assertAlmostEqual(probe(decoded)['duration'], 5.0, delta=0.05)
        tmp = self.cmp._tmp
        self.cmp.close()
        self.assertFalse(tmp.exists(), 'decoded audio is cleaned up')

    def test_close_stops_a_decode_still_running(self):
        # Quitting mid-decode (a long track or a movie's audio) must not leave ffmpeg running.
        real_popen = subprocess.Popen
        started = []

        def slow_popen(args, **kw):
            p = real_popen([sys.executable, '-c', 'import time; time.sleep(60)'], **kw)
            started.append(p)
            return p
        cmp = Compare(lambda job_id: None)
        with mock.patch('subprocess.Popen', slow_popen):
            entry = cmp._start_decode(str(self.dir / 'song.wv'), {'sample_rate': 44100})
            deadline = time.time() + 10
            while entry.proc is None and time.time() < deadline:
                time.sleep(0.02)
        self.assertIsNotNone(entry.proc)
        cmp.close()
        self.assertIsNotNone(started[0].poll(), 'the decoder was killed')
        self.assertTrue(entry.done.wait(5))
        self.assertFalse(entry.ok)
        self.assertIsNone(cmp._start_decode(str(self.dir / 'song.wv'), {}), 'nothing new starts after close')

    def test_not_done_means_no_compare(self):
        self.q.add_paths([str(self.dir / 'bars.mp4')])
        job = next(iter(self.q.jobs.values()))
        self.assertIsNone(self.cmp.info(job.id))
        self.assertIsNone(self.cmp.frame(job.id, 'out', 0))
        self.assertIsNone(self.cmp.media_path(job.id, 'out'))
        self.assertIsNone(self.cmp.info('nope'))


class ProbeEdgeTests(unittest.TestCase):
    def test_not_media_message_has_no_path(self):
        d = Path(tempfile.mkdtemp(prefix='conv-probe-'))
        try:
            f = d / 'notes.ts'      # TypeScript, not MPEG-TS
            f.write_text('export const answer: number = 42;\n', 'utf-8')
            from converter.probe import ProbeError
            with self.assertRaises(ProbeError) as cm:
                probe(str(f))
            self.assertNotIn(str(d), str(cm.exception))
            self.assertIn('Not a media file', str(cm.exception))
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_gif_fps_is_what_plays(self):
        d = Path(tempfile.mkdtemp(prefix='conv-probe-'))
        try:
            gif = d / 'fifteen.gif'
            ff('-f', 'lavfi', '-i', 'testsrc=s=64x48:r=15,trim=duration=4', str(gif))
            info = probe(str(gif))
            self.assertEqual((info['frames'], info['fps']), (60, 15.0))
        finally:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == '__main__':
    unittest.main()
