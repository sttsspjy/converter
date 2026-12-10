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


class WebCacheTests(unittest.TestCase):
    """An update must not show the previous version's cached pages (see app.refresh_web_cache)."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix='conv-cache-'))
        self.ui = self.dir / 'ui'
        (self.ui / 'js').mkdir(parents=True)
        (self.ui / 'index.html').write_text('<!doctype html>', 'utf-8')
        (self.ui / 'js' / 'app.js').write_text('1', 'utf-8')
        self.storage = self.dir / 'webview'
        self.cache = self.storage / 'EBWebView' / 'Default' / 'Cache'

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def fill_cache(self):
        self.cache.mkdir(parents=True, exist_ok=True)
        (self.cache / 'data_0').write_bytes(b'old page')

    def test_cache_survives_while_the_ui_is_unchanged_and_goes_when_it_changes(self):
        self.fill_cache()
        app.refresh_web_cache(self.storage, self.ui)          # first launch with this UI
        self.assertFalse(self.cache.exists())
        self.fill_cache()
        app.refresh_web_cache(self.storage, self.ui)          # same UI: the cache stays
        self.assertTrue((self.cache / 'data_0').exists())
        (self.ui / 'js' / 'app.js').write_text('22', 'utf-8')  # an update rewrote a script
        app.refresh_web_cache(self.storage, self.ui)
        self.assertFalse(self.cache.exists())
        self.assertTrue((self.ui / 'index.html').exists())     # only the cache is touched

    def test_missing_storage_is_fine(self):
        app.refresh_web_cache(self.storage, self.ui)
        self.assertTrue((self.storage / 'ui-fingerprint.txt').is_file())
