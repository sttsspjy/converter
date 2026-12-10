"""Pure planning tests: no ffmpeg needed.   .venv\\Scripts\\python -m unittest tests.test_plan"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from converter import tasks  # noqa: E402
from converter.settings import DEFAULTS  # noqa: E402

CAPS = {'nvenc': {'h264': True, 'hevc': True, 'av1': True}, 'opusenc': True, 'gifsicle': False}


def vinfo(w=1920, h=1080, fps=60.0, dur=60.0, **kw):
    base = {'kind': 'video', 'width': w, 'height': h, 'fps': fps, 'duration': dur, 'size': 100_000_000,
            'video_index': 0, 'audio_tracks': 1, 'audio_codecs': ['aac'], 'abitrate': 160_000, 'bit_depth': 8}
    base.update(kw)
    return base


def vs(**kw):
    s = dict(DEFAULTS['video'])
    s.update(kw)
    return s


class FitTests(unittest.TestCase):
    def test_landscape_and_portrait_use_short_side(self):
        self.assertEqual(tasks.fit_short(3840, 2160, 1080), (1920, 1080))
        self.assertEqual(tasks.fit_short(1080, 1920, 720), (720, 1280))

    def test_never_upscales_and_keeps_even(self):
        self.assertEqual(tasks.fit_short(1280, 720, 1080), (1280, 720))
        w, h = tasks.fit_short(1281, 721, 0)
        self.assertEqual((w % 2, h % 2), (0, 0))


class VideoPlanTests(unittest.TestCase):
    def test_quality_mode_4k_to_1080_hevc(self):
        p = tasks.video_plan(vinfo(3840, 2160), vs(resolution=1080), None, CAPS)
        self.assertEqual((p['width'], p['height']), (1920, 1080))
        self.assertEqual(p['encoder'], 'gpu')
        self.assertEqual(p['amode'], 'copy')

    def test_gpu_falls_back_to_cpu(self):
        p = tasks.video_plan(vinfo(), vs(codec='av1'), None, {'nvenc': {}})
        self.assertEqual(p['encoder'], 'cpu')

    def test_size_mode_downscales_when_budget_is_tight(self):
        # 10 MB for 3 minutes of 1080p60 is ~430 kbps: should drop resolution and fps.
        p = tasks.video_plan(vinfo(dur=180), vs(mode='size', target_mb=10, codec='h264'), None, CAPS)
        self.assertLess(p['height'], 1080)
        self.assertEqual(p['fps'], 30)
        self.assertEqual(p['amode'], 'aac')
        total_kbps = p['vkbps'] + p['akbps']
        self.assertLessEqual(total_kbps * 180 / 8, 10_000)  # kB

    def test_size_mode_keeps_resolution_when_budget_allows(self):
        p = tasks.video_plan(vinfo(dur=20), vs(mode='size', target_mb=50), None, CAPS)
        self.assertEqual((p['width'], p['height']), (1920, 1080))

    def test_size_mode_rejects_impossible_target(self):
        with self.assertRaises(tasks.PlanError) as cm:
            tasks.video_plan(vinfo(dur=3600), vs(mode='size', target_mb=10), None, CAPS)
        self.assertIn('Too long', str(cm.exception))
        self.assertEqual(cm.exception.kind, 'too_long')
        self.assertEqual(cm.exception.data['target_mb'], 10)
        self.assertIn(f'at least {cm.exception.data["need_mb"]} MB', str(cm.exception))

    def test_summaries_are_comma_joined(self):
        p = tasks.video_plan(vinfo(3840, 2160, fps=60), vs(resolution=720, fps=30), None, CAPS)
        self.assertEqual(p['summary'], 'HEVC GPU, 720p, Balanced, 30 fps')
        p = tasks.video_plan(vinfo(dur=180), vs(mode='size', target_mb=10, codec='h264'), None, CAPS)
        self.assertRegex(p['summary'], r'^H\.264 GPU, \d+p, \d+ kbps, 30 fps$')
        g = tasks.gif_plan({'kind': 'gif', 'width': 400, 'height': 300, 'fps': 20, 'duration': 3},
                           dict(DEFAULTS['gif'], fps=10), None, CAPS)
        self.assertEqual(g['summary'], 'GIF, 400×300, 10 fps, 256 colors')
        self.assertTrue(tasks.image_plan({'width': 800, 'height': 600}, {**DEFAULTS['image'], 'format': 'webp'}, None, {})
                        ['summary'].startswith('WebP, 800×600'))
        for summary in (p['summary'], g['summary']):
            self.assertNotIn('·', summary)

    def test_trim_shortens_duration_for_size_math(self):
        full = tasks.video_plan(vinfo(dur=600), vs(mode='size', target_mb=25), None, CAPS)
        trimmed = tasks.video_plan(vinfo(dur=600), vs(mode='size', target_mb=25), (100, 130), CAPS)
        self.assertGreater(trimmed['vkbps'], full['vkbps'] * 10)

    def test_ten_bit_kept_for_hevc_not_h264(self):
        self.assertTrue(tasks.video_plan(vinfo(bit_depth=10), vs(codec='hevc'), None, CAPS)['ten_bit'])
        self.assertFalse(tasks.video_plan(vinfo(bit_depth=10), vs(codec='h264'), None, CAPS)['ten_bit'])

    def test_pcm_audio_reencoded_for_mp4(self):
        p = tasks.video_plan(vinfo(audio_codecs=['pcm_s16le']), vs(), None, CAPS)
        self.assertEqual(p['amode'], 'aac')
        p = tasks.video_plan(vinfo(audio_codecs=['pcm_s16le']), vs(container='mkv'), None, CAPS)
        self.assertEqual(p['amode'], 'copy')


class AudioPlanTests(unittest.TestCase):
    def test_estimate(self):
        info = {'kind': 'audio', 'duration': 240, 'size': 30_000_000}
        p = tasks.audio_plan(info, dict(DEFAULTS['audio']), None, CAPS)
        self.assertAlmostEqual(p['estimate'], 240 * 128_000 / 8, delta=50_000)

    def test_missing_opusenc_is_reported(self):
        with self.assertRaises(tasks.PlanError) as cm:
            tasks.audio_plan({'kind': 'audio', 'duration': 10}, dict(DEFAULTS['audio']), None, {'opusenc': False})
        self.assertEqual((cm.exception.kind, cm.exception.data), ('needs_tool', {'tool': 'opusenc'}))

    def test_cover_note_in_summary(self):
        p = tasks.audio_plan({'kind': 'audio', 'duration': 10, 'has_cover': True},
                             dict(DEFAULTS['audio'], cover='shrink'), None, CAPS)
        self.assertEqual(p['summary'], 'Opus 128 kbps, cover shrunk')


class TrimArgsTests(unittest.TestCase):
    def test_indexed_file_seeks_straight_to_the_start(self):
        self.assertEqual(tasks.trim_args((12.5, 20.0), True, 'C:/v/clip.mp4'), ['-ss', '12.500'])
        self.assertEqual(tasks.trim_args((12.5, 20.0), False, 'C:/v/clip.mp4'), ['-t', '7.500'])
        self.assertEqual(tasks.trim_args((0, None), True, 'C:/v/clip.mp4'), [])

    def test_unindexed_file_seeks_early_and_cuts_after_decoding(self):
        self.assertEqual(tasks.trim_args((30.0, 40.0), True, 'C:/cam/00012.MTS'), ['-ss', '20.000'])
        self.assertEqual(tasks.trim_args((30.0, 40.0), False, 'C:/cam/00012.MTS'), ['-ss', '10.000', '-t', '10.000'])
        # less than the preroll in: decode from the very start
        self.assertEqual(tasks.trim_args((4.0, None), True, 'C:/rec.ts'), [])
        self.assertEqual(tasks.trim_args((4.0, None), False, 'C:/rec.ts'), ['-ss', '4.000'])
        self.assertEqual(tasks.trim_args((30.0, 40.0), False, 'C:/rec.ts', cut_in_output=False), ['-t', '10.000'])

    def test_gif_palette_never_sees_the_preroll(self):
        info = {'width': 640, 'height': 360, 'video_index': 0}
        s = dict(DEFAULTS['gif'])
        cmd = tasks._gif_cmd('C:/cam/a.mts', info, s, 640, 360, 15, 256, (30.0, 33.0), 'out.gif')
        fc = cmd[cmd.index('-filter_complex') + 1]
        self.assertTrue(fc.startswith('[0:0]trim=start=10.000,setpts=PTS-STARTPTS,fps=15,'), fc)
        self.assertEqual(cmd[:cmd.index('-i')], ['-ss', '20.000'])
        self.assertNotIn('10.000', cmd[cmd.index('-i') + 2:cmd.index('-filter_complex')])


class GpuNameTests(unittest.TestCase):
    def test_picks_the_nvidia_adapter(self):
        from converter.tools import pick_nvidia
        self.assertEqual(pick_nvidia(['Intel(R) UHD Graphics 770', 'NVIDIA GeForce RTX 4070 SUPER ']),
                         'NVIDIA GeForce RTX 4070 SUPER')
        self.assertIsNone(pick_nvidia(['AMD Radeon RX 7800 XT', None]))


if __name__ == '__main__':
    unittest.main()
