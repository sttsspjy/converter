"""Queue behavior without ffmpeg: order, removal while running, cancellation races, output
names, batch progress and error wording.   .venv\\Scripts\\python -m unittest tests.test_queue"""
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from converter import jobs, settings as settings_mod, tasks  # noqa: E402
from converter.jobs import Job, JobContext, Queue  # noqa: E402


class FakeSettings(settings_mod.Settings):
    def __init__(self, patch=None):
        self.path = Path(tempfile.gettempdir()) / 'converter-test-unused.json'
        self._lock = threading.Lock()
        self.data = settings_mod._merge(settings_mod.DEFAULTS, patch or {})

    def _save(self):
        pass


def make_job(q: Queue, path: Path, status='ready', task='image', progress=0.0) -> Job:
    job = Job(path, '')
    job.kind, job.task, job.tasks = task, task, [task]
    job.info = {'kind': task, 'width': 64, 'height': 64, 'duration': 10.0, 'size': 1}
    job.status, job.progress = status, progress
    with q.lock:
        q.jobs[job.id] = job
        q.rev += 1
    return job


class QueueTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='conv-queue-'))
        self.settings = FakeSettings({'output': {'mode': 'folder', 'folder': str(self.tmp / 'out')}})
        self.q = Queue(self.settings)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def src(self, name='a.png') -> Path:
        p = self.tmp / name
        p.write_bytes(b'x')
        return p


class ReorderTests(QueueTestBase):
    def test_listed_first_rest_keep_their_order(self):
        a, b, c, d = (make_job(self.q, self.src(f'{n}.png')) for n in 'abcd')
        rev = self.q.rev
        self.q.reorder([c.id, a.id])
        snap = self.q.snapshot(rev)
        self.assertEqual(snap['ids'], [c.id, a.id, b.id, d.id])
        self.assertGreater(snap['rev'], rev, 'poll() must report the new order')

    def test_unknown_and_duplicate_ids_are_ignored(self):
        a, b = (make_job(self.q, self.src(f'{n}.png')) for n in 'ab')
        self.q.reorder(['nope', b.id, b.id, 42, None])
        self.assertEqual(list(self.q.jobs), [b.id, a.id])

    def test_running_jobs_can_be_listed_and_keep_running(self):
        a = make_job(self.q, self.src('a.png'), status='running')
        b = make_job(self.q, self.src('b.png'))
        self.q.reorder([b.id, a.id])
        self.assertEqual(list(self.q.jobs), [b.id, a.id])
        self.assertEqual(a.status, 'running')

    def test_dispatcher_starts_queued_jobs_in_the_new_order(self):
        started = []
        gate = threading.Event()

        def fake_exec(ctx):
            started.append(ctx.job.id)
            gate.wait(5)
            Path(ctx.out).write_bytes(b'done')
        # Video jobs run one at a time, so the start order is observable.
        a, b, c = (make_job(self.q, self.src(f'{n}.mp4'), task='video') for n in 'abc')
        with mock.patch.dict(tasks.EXECUTORS, {'video': fake_exec}), \
                mock.patch.dict(tasks.PLANNERS, {'video': lambda *a: {'summary': 'x'}}), \
                mock.patch.object(jobs.TOOLS, 'caps', lambda: {}):
            self.q.reorder([c.id, b.id, a.id])
            self.q.start()
            deadline = time.time() + 10
            while len(started) < 3 and time.time() < deadline:
                gate.set()
                time.sleep(0.05)
            while self.q.busy() and time.time() < deadline:
                time.sleep(0.05)
        self.assertEqual(started, [c.id, b.id, a.id])


class RemoveWhileRunningTests(QueueTestBase):
    def test_running_job_leaves_the_list_once_it_stops(self):
        release = threading.Event()
        entered = threading.Event()

        def slow_exec(ctx):
            entered.set()
            release.wait(10)
            Path(ctx.out).write_bytes(b'img')
        job = make_job(self.q, self.src())
        with mock.patch.dict(tasks.EXECUTORS, {'image': slow_exec}), \
                mock.patch.object(jobs.TOOLS, 'caps', lambda: {}):
            self.q.start()
            self.assertTrue(entered.wait(5))
            self.q.remove([job.id])
            release.set()
            deadline = time.time() + 5
            while job.id in self.q.jobs and time.time() < deadline:
                time.sleep(0.02)
        self.assertNotIn(job.id, self.q.jobs, 'a removed job must not come back as "cancelled"')
        self.assertNotIn(job.id, self.q.snapshot()['ids'])

    def test_idle_jobs_are_removed_at_once(self):
        job = make_job(self.q, self.src())
        self.q.remove([job.id])
        self.assertNotIn(job.id, self.q.jobs)


class CancelRaceTests(QueueTestBase):
    def test_cancel_between_popen_and_proc_assignment_kills_the_process(self):
        job = make_job(self.q, self.src(), status='running', task='video')
        job.general = {'low_priority': False}
        ctx = JobContext(self.q, job, {}, str(self.tmp / 'o.mp4'), self.tmp)
        real_popen = subprocess.Popen

        def popen_then_cancel(*a, **kw):
            proc = real_popen(*a, **kw)
            self.q.cancel([job.id])     # arrives while job.proc is still None
            return proc
        sleeper = [sys.executable, '-c', 'import time; time.sleep(30)']
        t0 = time.time()
        with mock.patch.object(jobs.subprocess, 'Popen', popen_then_cancel):
            with self.assertRaises(jobs.Cancelled):
                ctx.tool(sleeper)
        self.assertLess(time.time() - t0, 10, 'the encode must stop, not run to the end')


class OutputNameTests(QueueTestBase):
    def resolve(self, src: Path, ext: str, mode='beside', conflict='rename', reserved=()):
        job = Job(src, '')
        job.output = {'mode': mode, 'folder': str(self.tmp / 'out'), 'conflict': conflict}
        self.q.reserved = {str(r).lower() for r in reserved}
        return self.q._resolve_output(job, ext)

    def test_beside_same_extension_gets_suffix(self):
        src = self.src('clip.mp4')
        self.assertEqual(self.resolve(src, '.mp4').name, 'clip (compressed).mp4')

    def test_skip_applies_to_the_compressed_name(self):
        src = self.src('clip.mp4')
        (self.tmp / 'clip (compressed).mp4').write_bytes(b'old')
        self.assertIsNone(self.resolve(src, '.mp4', conflict='skip'))

    def test_overwrite_applies_to_the_compressed_name(self):
        src = self.src('clip.mp4')
        (self.tmp / 'clip (compressed).mp4').write_bytes(b'old')
        self.assertEqual(self.resolve(src, '.mp4', conflict='overwrite').name, 'clip (compressed).mp4')

    def test_rename_counts_up(self):
        src = self.src('clip.mp4')
        (self.tmp / 'clip (compressed).mp4').write_bytes(b'old')
        self.assertEqual(self.resolve(src, '.mp4').name, 'clip (compressed 2).mp4')

    def test_never_overwrites_the_source(self):
        src = self.src('song.flac')
        out = self.resolve(src, '.flac', conflict='overwrite')
        self.assertNotEqual(out, src)

    def test_name_reserved_by_a_running_job_is_not_reused(self):
        src = self.src('clip.mov')
        taken = self.tmp / 'out' / 'clip.mp4'
        out = self.resolve(src, '.mp4', mode='folder', conflict='overwrite', reserved=[taken])
        self.assertEqual(out.name, 'clip (compressed).mp4')

    def test_folder_mode_skip_existing(self):
        src = self.src('song.flac')
        (self.tmp / 'out').mkdir()
        (self.tmp / 'out' / 'song.opus').write_bytes(b'x')
        self.assertIsNone(self.resolve(src, '.opus', mode='folder', conflict='skip'))


class ProgressTests(QueueTestBase):
    def test_batch_progress_never_drops_when_a_job_finishes(self):
        a = make_job(self.q, self.src('a.png'), status='running', progress=0.9)
        b = make_job(self.q, self.src('b.png'), status='running', progress=0.1)
        self.q.batch = {a.id, b.id}
        before = self.q.overall()[2]
        self.q.update(a, status='done', progress=1.0)
        active, total, after = self.q.overall()
        self.assertEqual((active, total), (1, 2))
        self.assertGreaterEqual(after, before)
        self.assertAlmostEqual(after, 0.55)

    def test_idle_is_zero(self):
        self.assertEqual(self.q.overall(), (0, 0, 0.0))

    def test_batch_failed(self):
        a = make_job(self.q, self.src('a.png'), status='error')
        self.q.batch = {a.id}
        self.assertTrue(self.q.batch_failed())


class TrimTests(QueueTestBase):
    def test_reversed_or_empty_range_is_ignored(self):
        job = make_job(self.q, self.src('v.mp4'), task='video')
        self.q.set_trim(job.id, 2, 5)
        self.assertEqual(job.trim, (2.0, 5.0))
        self.q.set_trim(job.id, 6, 3)
        self.assertEqual(job.trim, (2.0, 5.0))
        self.q.set_trim(job.id, 10, None)       # starts at the very end
        self.assertEqual(job.trim, (2.0, 5.0))


class HintTests(unittest.TestCase):
    def test_busy_gpu_offers_cpu_retry(self):
        for line in ('[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: out of memory (10)',
                     '[hevc_nvenc @ 0x1] No capable devices found'):
            hint = jobs.classify_failure(line, gpu=True)
            self.assertEqual(hint, {'text': jobs.GPU_BUSY, 'action': 'retry_cpu'})
        self.assertIsNone(jobs.classify_failure('OpenEncodeSessionEx failed', gpu=False))

    def test_damaged_input_offers_trim_only_when_trimmable(self):
        log = 'Error while decoding stream #0:0: Invalid data found when processing input'
        self.assertEqual(jobs.classify_failure(log, can_trim=True)['action'], 'trim')
        self.assertIsNone(jobs.classify_failure(log, can_trim=False)['action'])

    def test_disk_full(self):
        out = Path(tempfile.gettempdir()) / 'clip.mp4'
        hint = jobs.classify_failure('av_interleaved_write_frame(): No space left on device', out=out)
        self.assertIn('disk is full', hint['text'])
        self.assertIsNone(hint['action'])

    def test_unknown_failure_has_no_hint(self):
        self.assertIsNone(jobs.classify_failure('Something nobody has seen before', src=__file__))

    def test_vanished_source(self):
        gone = str(Path(tempfile.gettempdir()) / 'definitely-not-here-123.mp4')
        hint = jobs.classify_failure(f'{gone}: No such file or directory', src=gone)
        self.assertIn('moved or deleted', hint['text'])

    def test_locked_output_is_named(self):
        out = Path(tempfile.gettempdir()) / 'out' / 'clip.mp4'
        e = PermissionError(13, 'The process cannot access the file', str(out.with_name('clip.part.mp4')),
                            32, str(out))
        self.assertIn('another program has it open', jobs.os_error_hint(e, __file__, out)['text'])

    def test_missing_tool_is_not_blamed_on_the_output_folder(self):
        out = Path(tempfile.gettempdir()) / 'out' / 'clip.mp4'
        e = FileNotFoundError(2, 'The system cannot find the file specified')
        self.assertIsNone(jobs.os_error_hint(e, __file__, out))


class FailureFieldsTests(QueueTestBase):
    def run_failing(self, exc):
        def boom(ctx):
            raise exc
        job = make_job(self.q, self.src('v.mp4'), task='video')
        with mock.patch.dict(tasks.EXECUTORS, {'video': boom}), \
                mock.patch.dict(tasks.PLANNERS, {'video': lambda *a: {'summary': 'x', 'encoder': 'gpu'}}), \
                mock.patch.object(jobs.TOOLS, 'caps', lambda: {}):
            self.q.start()
            deadline = time.time() + 5
            while self.q.busy() and time.time() < deadline:
                time.sleep(0.02)
        return job

    def test_error_keeps_the_raw_line_and_hint_explains(self):
        raw = '[hevc_nvenc @ 000001] OpenEncodeSessionEx failed: incompatible client key (21)'
        job = self.run_failing(jobs.EncodeError(raw, raw))
        self.assertEqual(job.status, 'error')
        self.assertEqual(job.error, raw)
        self.assertEqual(job.hint['action'], 'retry_cpu')
        self.assertIn('hint', job.public())

    def test_source_deleted_before_the_start_gets_the_hint(self):
        job = make_job(self.q, self.src('gone.mp4'), task='video')
        Path(job.path).unlink()
        with mock.patch.object(jobs.TOOLS, 'caps', lambda: {}):
            self.q.start()
            deadline = time.time() + 5
            while self.q.busy() and time.time() < deadline:
                time.sleep(0.02)
        self.assertEqual(job.status, 'error')
        self.assertIn('moved or deleted', job.hint['text'])

    def test_size_is_known_before_probing(self):
        f = self.src('early.mp4')
        f.write_bytes(b'x' * 1234)
        job = Job(f, '')
        self.assertEqual((job.size, job.public()['size'], job.public()['estimate']), (1234, 1234, None))

    def test_restart_clears_hint_and_written(self):
        job = self.run_failing(jobs.EncodeError('No capable devices found', ''))
        job.written, job.estimate = 123, 456
        with self.q.lock:            # the dispatcher can't pick it up while we look
            self.q.start([job.id])
            self.assertEqual((job.status, job.hint, job.written, job.error), ('queued', None, None, None))
            self.assertIsNone(job.estimate)
            self.q.cancel([job.id])


class OverrideTests(QueueTestBase):
    def test_task_settings_merges_known_keys_of_the_right_type(self):
        base = dict(settings_mod.DEFAULTS['video'])
        got = jobs.task_settings(base, 'video', {'encoder': 'cpu', 'bogus': 1, 'target_mb': 'big',
                                                 'quality': 4, 'auto_scale': 0})
        self.assertEqual((got['encoder'], got['quality']), ('cpu', 4))
        self.assertNotIn('bogus', got)
        self.assertEqual(got['target_mb'], base['target_mb'])
        self.assertEqual(got['auto_scale'], base['auto_scale'])
        self.assertEqual(jobs.task_settings(base, 'video', None), base)

    def test_retry_on_cpu_is_for_this_run_only(self):
        job = make_job(self.q, self.src('v.mp4'), task='video', status='error')
        with self.q.lock:            # the dispatcher can't pick it up while we look
            self.assertEqual(self.q.start([job.id], {'encoder': 'cpu'}), 1)
            self.q.cancel([job.id])
        self.assertEqual(job.settings['encoder'], 'cpu')
        self.assertEqual(self.settings.get()['video']['encoder'], 'gpu', 'global settings untouched')


class WrittenBytesTests(QueueTestBase):
    def ctx(self):
        job = make_job(self.q, self.src('v.mp4'), status='running', task='video')
        job.general = {'low_priority': False}
        return job, JobContext(self.q, job, {}, str(self.tmp / 'o.part.mp4'), self.tmp)

    def test_ffmpeg_total_size_is_reported_for_the_real_output(self):
        job, ctx = self.ctx()
        script = ('import sys\n'
                  'for n in (1000, 50000, 123456):\n'
                  '    print(f"total_size={n}"); print("out_time_us=500000"); sys.stdout.flush()\n')
        ctx._run([sys.executable, '-c', script, ctx.out], (0, 1), None, 'ffmpeg')
        self.assertEqual(job.written, 123456)

    def test_reported_while_running_when_the_duration_is_unknown(self):
        # Without a duration there is no progress line to bump rev, and written is the only
        # live sign of work, so poll() has to see it before the run ends.
        job, ctx = self.ctx()
        ctx.duration = 0
        seen = []
        real_update = self.q.update

        def update(j, **kw):
            if 'written' in kw:
                seen.append(kw['written'])
            real_update(j, **kw)
        script = 'print("total_size=4096"); print("out_time_us=N/A"); print("progress=continue")'
        with mock.patch.object(self.q, 'update', update):
            ctx._run([sys.executable, '-c', script, ctx.out], (0, 1), None, 'ffmpeg')
        self.assertEqual(seen, [4096])

    def test_analysis_pass_to_null_is_ignored(self):
        job, ctx = self.ctx()
        script = 'print("total_size=999"); print("out_time_us=1")'
        ctx._run([sys.executable, '-c', script, '-f', 'null', '-'], (0, 1), None, 'ffmpeg')
        self.assertIsNone(job.written)

    def test_opusenc_output_is_measured(self):
        job, ctx = self.ctx()
        script = ('import sys, time\n'
                  'with open(sys.argv[1], "wb") as f:\n'
                  '    for i in range(8):\n'
                  '        f.write(b"x" * 4096); f.flush()\n'
                  '        sys.stderr.write(f"\\r[|] 00:00:0{i}.00 realtime"); sys.stderr.flush()\n'
                  '        time.sleep(0.15)\n')
        ctx._run([sys.executable, '-c', script, ctx.out], (0, 1), None, 'timecode', duration=8)
        self.assertGreater(job.written or 0, 0)
        self.assertLessEqual(job.written, 8 * 4096)


if __name__ == '__main__':
    unittest.main()
