"""The command line: which task a wish becomes, and what it prints. The last class converts for real and is skipped
without ffmpeg and opusenc.   .venv\\Scripts\\python -m unittest tests.test_cli"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from converter import cli, settings as settings_mod  # noqa: E402
from converter.jobs import task_settings  # noqa: E402
from converter.tools import TOOLS  # noqa: E402


class FakeSettings(settings_mod.Settings):
    def __init__(self, patch=None):
        self._lock = threading.Lock()
        self.data = settings_mod._merge(settings_mod.DEFAULTS, patch or {})

    def _save(self):
        raise AssertionError('the command line never changes the settings')


def chosen(kind, line, patch=None):
    base = FakeSettings(patch).get()
    task, overrides = cli.choose(kind, base, cli.arguments().parse_args(['x', *line.split()]))
    merged = task_settings(base[task], task, overrides)
    # Nothing it wants is thrown away for being of the wrong type or name.
    for k, v in overrides.items():
        assert merged[k] == v, k
    return task, merged


class ChooseTests(unittest.TestCase):
    def test_formats(self):
        for kind, to, task, key, value in [
            ('audio', 'opus', 'audio', 'format', 'opus'), ('audio', 'm4a', 'audio', 'format', 'aac'),
            ('video', 'mp3', 'audio', 'format', 'mp3'), ('video', 'mkv', 'video', 'container', 'mkv'),
            ('video', 'gif', 'gif', 'format', 'gif'), ('video', 'webp', 'gif', 'format', 'webp'),
            ('gif', 'mp4', 'gif', 'format', 'mp4'), ('image', 'webp', 'image', 'format', 'webp'),
            ('image', 'JPEG', 'image', 'format', 'jpg'),
        ]:
            got = chosen(kind, f'--to {to}')
            self.assertEqual((got[0], got[1][key]), (task, value), f'{kind} to {to}')

    def test_what_cannot_be(self):
        for kind, line in [('audio', '--to mp4'), ('image', '--to opus'), ('image', '--to gif'), ('video', '--to png'), ('gif', '--to mkv'),
                           ('audio', '--to flac --kbps 128'), ('audio', '--to opus --max-mb 5'), ('audio', '--to mp3 --size 500'),
                           ('image', '--to webp --start 3'), ('gif', '--codec av1')]:
            with self.assertRaises(cli.Unfit, msg=f'{kind} {line}'):
                chosen(kind, line)

    def test_wishes(self):
        self.assertEqual(chosen('audio', '--to opus')[1]['opus_kbps'], 128)
        self.assertEqual(chosen('audio', '--to opus', {'audio': {'opus_kbps': 192}})[1]['opus_kbps'], 192, 'as set in the app')
        self.assertEqual(chosen('audio', '--to opus --quality small')[1]['opus_kbps'], 96)
        self.assertEqual(chosen('audio', '--to opus --quality small --kbps 72')[1]['opus_kbps'], 72, 'the exact one wins')
        self.assertEqual(chosen('audio', '--quality best', {'audio': {'format': 'mp3'}})[1]['mp3_kbps'], 320)
        video = chosen('video', '--max-mb 9.5 --size 720 --codec av1')[1]
        self.assertEqual((video['mode'], video['target_mb'], video['resolution'], video['codec']), ('size', 9.5, 720, 'av1'))
        gif = chosen('video', '--to gif --max-mb 8 --size 480')[1]
        self.assertEqual((gif['limit_on'], gif['limit_mb'], gif['max_side']), (True, 8, 480))
        self.assertEqual(chosen('video', '--quality smallest', {'video': {'mode': 'size'}})[1]['mode'], 'quality')

    def test_times(self):
        self.assertEqual([cli.seconds(t) for t in ('90', '1:30', '0:01:30.5')], [90, 90, 90.5])
        for bad in ('x', '-3', '1:2:3:4', '', 'nan', 'inf'):
            with self.assertRaises(cli.argparse.ArgumentTypeError, msg=bad):
                cli.seconds(bad)
        with self.assertRaises(cli.Unfit):
            cli.check_trim(20, None, 10)
        with self.assertRaises(cli.Unfit):
            cli.check_trim(5, 4, 10)
        cli.check_trim(2, 30, 10)

    def test_wrong_arguments_say_so(self):
        for line in (['a', '--to', 'exe'], ['a', '--kbps', '0'], ['a', '--max-mb', 'nan'], []):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as e:
                cli.arguments().parse_args(line)
            self.assertEqual(e.exception.code, 2)

    def test_a_missing_file(self):
        a = cli.arguments().parse_args([r'Q:\nowhere\a.flac', '--to', 'opus'])
        files = cli.convert(a, cli.Teller(True), threading.Event(), FakeSettings())
        self.assertEqual((files[0]['status'], files[0]['error']), ('error', 'There is no such file'))


@unittest.skipUnless(TOOLS.ffmpeg and TOOLS.ffprobe and TOOLS.opusenc, 'needs ffmpeg and opusenc')
class ForRealTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix='conv-cli-'))
        self.env = {**os.environ, 'APPDATA': str(self.dir / 'appdata')}   # not the owner's settings

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def make(self, name, *args):
        path = self.dir / name
        subprocess.run([TOOLS.ffmpeg, '-v', 'error', '-y', *args, str(path)], check=True)
        return path

    def run_cli(self, *args):
        r = subprocess.run([sys.executable, str(ROOT / 'cli.py'), *map(str, args), '--json'], capture_output=True, env=self.env, timeout=120)
        lines = [json.loads(line) for line in r.stdout.decode('utf-8').splitlines()]
        return r.returncode, lines

    def test_flac_to_opus_keeps_the_original_and_its_tags(self):
        src = self.make('노래 1.flac', '-f', 'lavfi', '-i', 'sine=f=440:d=5', '-metadata', 'title=곡')
        before = src.read_bytes()
        code, lines = self.run_cli(src, '--to', 'opus')
        end = lines[-1]
        self.assertEqual((code, end['event'], end['files'][0]['status']), (0, 'end', 'done'), lines)
        out = Path(end['files'][0]['out'])
        self.assertEqual((out.name, out.parent, src.read_bytes()), ('노래 1.opus', self.dir, before))
        tags = subprocess.run([TOOLS.ffprobe, '-v', 'error', '-show_entries', 'stream=codec_name:stream_tags=title', str(out)], capture_output=True)
        self.assertIn('codec_name=opus', tags.stdout.decode('utf-8'))
        self.assertIn('곡', tags.stdout.decode('utf-8'))

    def test_a_folder_with_one_that_does_not_fit(self):
        (self.dir / 'in').mkdir()
        self.make('in/a.wav', '-f', 'lavfi', '-i', 'sine=d=2')
        self.make('in/b.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:d=1')
        code, lines = self.run_cli(self.dir / 'in', self.dir / 'gone.mp3', '--to', 'mkv', '--out', self.dir / 'out')
        by = {Path(f['src']).name: f for f in lines[-1]['files']}
        self.assertEqual(code, 1)
        self.assertEqual({n: f['status'] for n, f in by.items()}, {'gone.mp3': 'error', 'a.wav': 'error', 'b.mp4': 'done'}, by)
        self.assertEqual(Path(by['b.mp4']['out']), self.dir / 'out' / 'in' / 'b.mkv')

    def test_a_part_of_a_video_as_a_gif(self):
        src = self.make('clip.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=6')
        code, lines = self.run_cli(src, '--to', 'gif', '--start', '0:01', '--end', '3', '--size', '160')
        self.assertEqual(code, 0, lines)
        out = subprocess.run([TOOLS.ffprobe, '-v', 'error', '-show_entries', 'stream=width:format=duration', '-of', 'csv=p=0',
                              lines[-1]['files'][0]['out']], capture_output=True, text=True).stdout.split()
        self.assertEqual(out[0], '160')
        self.assertAlmostEqual(float(out[1]), 2, delta=0.3)

    def test_closing_its_input_cancels_and_leaves_nothing_behind(self):
        src = self.make('long.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=40', '-preset', 'ultrafast')
        p = subprocess.Popen([sys.executable, str(ROOT / 'cli.py'), str(src), '--to', 'mkv', '--codec', 'av1', '--quality', 'best', '--json', '--stop-on-eof'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=self.env)
        self.assertEqual(json.loads(p.stdout.readline())['event'], 'progress')
        p.stdin.close()
        lines = p.stdout.read().decode('utf-8').splitlines()
        p.stdout.close()
        self.assertEqual(p.wait(20), 3)
        self.assertEqual(json.loads(lines[-1])['files'][0]['status'], 'cancelled')
        self.assertEqual(sorted(f.name for f in self.dir.glob('*.m*')), ['long.mp4'])


class MissingToolsTests(unittest.TestCase):
    def test_a_failed_download_is_told(self):
        class Fetcher:
            def __init__(self, on_done):
                self.on_done = on_done

            def start(self, names):
                self.on_done()

            def snapshot(self):
                return {'active': None, 'total': 0, 'done': 0, 'error': 'Download failed: offline'}
        with mock.patch.object(cli.fetch, 'Fetcher', Fetcher), self.assertRaises(SystemExit) as e:
            cli.get_tools(['ffmpeg'], cli.Teller(True), threading.Event())
        self.assertIn('offline', str(e.exception))


if __name__ == '__main__':
    unittest.main()
