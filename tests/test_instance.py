"""Single-instance forwarding: a second launch hands its paths to the running window.
.venv\\Scripts\\python -m unittest tests.test_instance"""
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app  # noqa: E402


class ForwardingTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix='conv-inst-'))
        p = mock.patch.object(app, 'LOCK', self.dir / 'instance.json')
        p.start()
        self.addCleanup(p.stop)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_slow_handler_does_not_turn_away_the_next_launch(self):
        got, lock = [], threading.Lock()

        def on_paths(paths):          # adding a big folder takes a while
            time.sleep(2.5)
            with lock:
                got.append(paths)
        srv = app.listen_for_instances(on_paths)
        try:
            self.assertTrue(app.forward_to_running(['a.mp4']))
            # The first handler is still busy; this one has 1.5 s to get its "ok".
            self.assertTrue(app.forward_to_running(['b.mp4']))
            deadline = time.time() + 6
            while len(got) < 2 and time.time() < deadline:
                time.sleep(0.05)
            self.assertEqual(sorted(got), [['a.mp4'], ['b.mp4']])
        finally:
            srv.close()

    def test_wrong_token_is_ignored(self):
        got = []
        srv = app.listen_for_instances(got.append)
        try:
            meta = app.LOCK.read_text('utf-8').replace('"token": "', '"token": "x')
            app.LOCK.write_text(meta, 'utf-8')
            self.assertFalse(app.forward_to_running(['a.mp4']))
            time.sleep(0.2)
            self.assertEqual(got, [])
        finally:
            srv.close()

    def test_no_running_instance(self):
        self.assertFalse(app.forward_to_running(['a.mp4']))


if __name__ == '__main__':
    unittest.main()
