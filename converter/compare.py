"""Before/after compare for finished jobs: aligned full-resolution frames from a job's source
and output, and something WebView2 can play for audio A/B.

Alignment. Output time t (seconds from the output's first frame) shows output frame
F = the frame on screen at t. A trimmed encode starts at the first source frame at or after
the trim start (ffmpeg's accurate -ss): the anchor. The source frame behind F is the last one
before anchor + (F - first output frame) + half an output frame, which is exactly what ffmpeg's
fps filter keeps when it lowers the frame rate (round=near keeps the last input frame that
rounds into each output slot), and the same frame when the rate is unchanged. Frame times come
from the files themselves (ffprobe packet timestamps in a small window around the moment, or
Pillow's frame durations for GIF / WebP), so variable frame rates and odd start times line up
too, and each frame is cut with a seek point halfway between it and the previous frame, which
makes ffmpeg return exactly that frame.

Only a job's own source and output are ever read; the server never takes a path.
"""
from __future__ import annotations

import atexit
import bisect
import io
import logging
import os
import shutil
import tempfile
import threading
import time
from collections import OrderedDict
from pathlib import Path

from .probe import frame_delay, probe
from .tools import TOOLS, popen_flags, run

log = logging.getLogger('converter.compare')

VIDEO_CAP = 2160          # frames taller than this are scaled down (8K video)
STILL_CAP = 4320          # still images may be bigger: zooming into photos matters
PNG_LIMIT = 24_000_000    # PNGs bigger than this go out as JPEG quality 96, 4:4:4
EPS = 1e-4
CACHE_BYTES = 192_000_000
KEEP_DECODED = 12         # decoded FLACs kept for A/B before the oldest is deleted
# Containers whose seeking guesses (no index): MPEG-TS/M2TS, MPEG-PS, FLV. Frames from them are
# decoded from PREROLL seconds earlier, which covers keyframe intervals up to that long.
UNINDEXED = {'.ts', '.mts', '.m2ts', '.m2t', '.mpg', '.mpeg', '.vob', '.flv'}
PREROLL = 6.0

IMAGE_LABEL = {'.jpg': 'JPEG', '.jpeg': 'JPEG', '.png': 'PNG', '.webp': 'WebP', '.avif': 'AVIF', '.gif': 'GIF',
               '.heic': 'HEIC', '.jxl': 'JPEG XL', '.bmp': 'BMP', '.tif': 'TIFF', '.tiff': 'TIFF'}
VCODEC_LABEL = {'h264': 'H.264', 'hevc': 'HEVC', 'av1': 'AV1', 'vp9': 'VP9', 'vp8': 'VP8', 'mpeg4': 'MPEG-4',
                'mpeg2video': 'MPEG-2', 'mpeg1video': 'MPEG-1', 'prores': 'ProRes', 'dnxhd': 'DNxHD',
                'wmv3': 'WMV', 'wmv2': 'WMV', 'wmv1': 'WMV', 'vc1': 'VC-1', 'theora': 'Theora', 'gif': 'GIF',
                'ffv1': 'FFV1', 'utvideo': 'Ut Video', 'rawvideo': 'Raw', 'mjpeg': 'MJPEG', 'h263': 'H.263',
                'flv1': 'FLV', 'cfhd': 'CineForm', 'hap': 'HAP'}
ACODEC_LABEL = {'flac': 'FLAC', 'opus': 'Opus', 'mp3': 'MP3', 'aac': 'AAC', 'alac': 'ALAC', 'ape': 'APE',
                'wavpack': 'WavPack', 'vorbis': 'Vorbis', 'ac3': 'AC-3', 'eac3': 'E-AC-3', 'dts': 'DTS',
                'truehd': 'TrueHD', 'wmav1': 'WMA', 'wmav2': 'WMA', 'wmapro': 'WMA Pro',
                'wmalossless': 'WMA Lossless', 'tta': 'TTA', 'mp2': 'MP2', 'speex': 'Speex', 'amr_nb': 'AMR'}

# What WebView2 (Chromium) plays in <audio>: container -> audio codecs. ALAC, APE, WavPack,
# DSD, WMA, AIFF and Matroska audio are decoded to FLAC instead.
PLAYABLE_AUDIO = {
    '.flac': {'flac'}, '.mp3': {'mp3'}, '.aac': {'aac'},
    '.m4a': {'aac', 'flac', 'opus', 'mp3'}, '.mp4': {'aac', 'flac', 'opus', 'mp3'},
    '.m4v': {'aac', 'mp3'}, '.mov': {'aac', 'mp3'},
    '.ogg': {'opus', 'vorbis', 'flac'}, '.oga': {'opus', 'vorbis', 'flac'}, '.opus': {'opus'},
    '.webm': {'opus', 'vorbis'},
    '.wav': {'pcm_u8', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le'},
}
PLAYABLE_VIDEO = {'.mp4': {'h264', 'vp9', 'av1'}, '.m4v': {'h264'}, '.mov': {'h264'},
                  '.webm': {'vp8', 'vp9', 'av1'}}
SHOWABLE_IMAGE = {'.gif', '.webp', '.png', '.jpg', '.jpeg', '.avif', '.bmp'}
PILLOW_EXTS = {'.gif', '.webp', '.png', '.jpg', '.jpeg', '.avif', '.bmp', '.tif', '.tiff'}


# ── frame picking (pure) ───────────────────────────────────────────────────

def displayed_at(times: list[float], x: float) -> int:
    """Index of the frame on screen at time x: the last one starting at or before x
    (the first frame if x is before everything)."""
    return max(0, bisect.bisect_right(times, x + EPS) - 1)


def last_before(times: list[float], x: float) -> int:
    """Index of the last frame starting strictly before x (the first frame if none does)."""
    return max(0, bisect.bisect_left(times, x - EPS) - 1)


def first_from(times: list[float], x: float) -> int:
    """Index of the first frame at or after x (the last frame if none is)."""
    return min(len(times) - 1, bisect.bisect_left(times, x - EPS))


def seek_point(t: float, prev: float | None) -> float:
    """An -ss value that makes ffmpeg's accurate seek return exactly the frame at t: halfway
    back to the previous frame (frames before the seek point are dropped)."""
    return (prev + t) / 2 if prev is not None else t - 0.0005


def grid(first: float, fps: float | None, a: float, b: float) -> list[float]:
    """Frame times of a constant-rate stream between a and b, for files without timestamps."""
    if not fps or fps <= 0:
        return [max(first, a)]
    i0 = max(0, int((a - first) * fps))
    i1 = max(i0 + 1, int((b - first) * fps) + 2)
    return [first + i / fps for i in range(i0, i1)]


def size_target(task: str | None, settings: dict | None) -> int | None:
    """The size in bytes this job's run was asked to stay under (video "Fit a file size", GIF
    "Keep it under a size"), or None."""
    s = settings or {}
    try:
        if task == 'video' and s.get('mode') == 'size':
            return int(float(s['target_mb']) * 1_000_000)
        if task == 'gif' and s.get('limit_on'):
            return int(float(s['limit_mb']) * 1_000_000)
    except (KeyError, TypeError, ValueError):
        pass
    return None


# ── one side of a compare ──────────────────────────────────────────────────

class Media:
    """A file we can pull frames from: ffmpeg (video, odd stills) or Pillow (GIF, WebP, images)."""

    def __init__(self, path: str, engine: str, *, stream=None, start=0.0, fps=None, width=None, height=None,
                 still=False, alpha=False):
        self.path = path
        self.engine = engine
        self.stream = stream
        self.start = start or 0.0
        self.fps = fps
        self.width, self.height = width, height
        self.still = still
        self.alpha = alpha
        st = os.stat(path)
        self.key = (path, st.st_size, st.st_mtime_ns)
        self.first: float | None = None
        self.times: list[float] | None = None    # Pillow: every frame's start time

    @property
    def cap(self) -> int:
        return STILL_CAP if self.still else VIDEO_CAP


def _has_alpha(pix_fmt: str | None) -> bool:
    pf = pix_fmt or ''
    return pf.startswith(('yuva', 'rgba', 'bgra', 'argb', 'abgr', 'ya', 'gbrap')) or pf == 'pal8'


def _pillow_ok(path: str) -> bool:
    if Path(path).suffix.lower() not in PILLOW_EXTS:
        return False
    try:
        from PIL import Image
        with Image.open(path):
            return True
    except Exception:
        return False


def media_for(path: str, info: dict) -> Media:
    kind = info.get('kind')
    ext = Path(path).suffix.lower()
    w, h = info.get('width'), info.get('height')
    if kind == 'video' and ext not in ('.gif', '.webp'):
        return Media(path, 'ffmpeg', stream=info.get('video_index'), start=info.get('start_time') or 0.0,
                     fps=info.get('fps'), width=w, height=h, alpha=_has_alpha(info.get('pix_fmt')))
    if kind in ('gif', 'image') and _pillow_ok(path):
        still = kind == 'image' and not info.get('animated')
        return Media(path, 'pillow', width=w, height=h, still=still)
    return Media(path, 'ffmpeg', stream=info.get('video_index'), start=info.get('start_time') or 0.0,
                 fps=info.get('fps'), width=w, height=h, still=kind == 'image',
                 alpha=_has_alpha(info.get('pix_fmt')))


def _label(info: dict, path: str, audio: bool) -> str:
    ext = Path(path).suffix.lower()
    if audio:
        c = str(info.get('acodec') or '')
        if c.startswith('pcm_'):
            return {'.wav': 'WAV', '.aif': 'AIFF', '.aiff': 'AIFF'}.get(ext, 'PCM')
        if c.startswith('dsd_'):
            return 'DSD'
        return ACODEC_LABEL.get(c) or (c.upper() if c else ext.lstrip('.').upper())
    if info.get('kind') in ('image', 'gif'):
        return IMAGE_LABEL.get(ext, ext.lstrip('.').upper())
    c = str(info.get('vcodec') or '')
    return VCODEC_LABEL.get(c) or c.upper() or ext.lstrip('.').upper()


def audio_playable(path: str, codec: str | None) -> bool:
    return (codec or '') in PLAYABLE_AUDIO.get(Path(path).suffix.lower(), ())


def visual_playable(path: str, info: dict) -> bool:
    ext = Path(path).suffix.lower()
    if info.get('kind') in ('image', 'gif'):
        return ext in SHOWABLE_IMAGE
    return (info.get('vcodec') or '') in PLAYABLE_VIDEO.get(ext, ())


def _sniff(data: bytes) -> str:
    if data[:3] == b'\xff\xd8\xff':
        return 'image/jpeg'
    if data[:8] == b'\x89PNG\r\n\x1a\n':
        return 'image/png'
    if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'image/webp'
    if data[:6] in (b'GIF87a', b'GIF89a'):
        return 'image/gif'
    return 'application/octet-stream'


def _encode(img, icc=None) -> tuple[bytes, str]:
    """PNG, or JPEG q96 without chroma subsampling when the PNG would be huge."""
    buf = io.BytesIO()
    kw = {'icc_profile': icc} if icc else {}
    img.save(buf, 'PNG', compress_level=3, **kw)
    if buf.tell() <= PNG_LIMIT:
        return buf.getvalue(), 'image/png'
    if img.mode != 'RGB':
        img = img.convert('RGB')
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=96, subsampling=0, **kw)
    return buf.getvalue(), 'image/jpeg'


class _LRU:
    def __init__(self, max_bytes: int):
        self.max = max_bytes
        self.items: OrderedDict = OrderedDict()
        self.size = 0
        self.lock = threading.Lock()

    def get(self, key):
        with self.lock:
            v = self.items.get(key)
            if v is not None:
                self.items.move_to_end(key)
            return v

    def put(self, key, value: tuple):
        n = len(value[0])
        if n > self.max // 4:
            return
        with self.lock:
            old = self.items.pop(key, None)
            if old is not None:
                self.size -= len(old[0])
            self.items[key] = value
            self.size += n
            while self.size > self.max and self.items:
                _, v = self.items.popitem(last=False)
                self.size -= len(v[0])


class _Decode:
    def __init__(self, path: Path):
        self.path = path
        self.done = threading.Event()
        self.ok = False
        self.used = time.time()
        self.proc = None            # the ffmpeg decoding it, killed by Compare.close()


# ── the compare engine ─────────────────────────────────────────────────────

class Compare:
    def __init__(self, get_job):
        """get_job(job_id) -> Job | None"""
        self.get_job = get_job
        self.urls = None                       # MediaServer, set by the Api
        self.lock = threading.Lock()
        self.frames = _LRU(CACHE_BYTES)
        self.scans: OrderedDict = OrderedDict()
        self.out_info: dict = {}                # (path, size, mtime) -> probe info
        self.media: dict = {}                   # (path, size, mtime, stream) -> Media
        self.inflight: dict = {}
        self.render_slots = threading.BoundedSemaphore(3)
        self.decodes: dict = {}                 # (path, size, mtime) -> _Decode
        self._decode_no = 0
        self._tmp: Path | None = None
        self._closed = False
        atexit.register(self.close)
        threading.Thread(target=_sweep_stale, daemon=True, name='compare-sweep').start()

    # ── info ──
    def _done_output(self, job) -> str | None:
        if job is None or job.status != 'done' or not job.out:
            return None
        try:
            size = os.path.getsize(job.out) if os.path.isfile(job.out) else None
        except OSError:
            return None
        # A later job (conflict = overwrite) or another program may have replaced the file:
        # then it isn't this job's output, and its frames wouldn't line up with this source.
        if size is None or (job.out_size is not None and size != job.out_size):
            return None
        return job.out

    def _probe_out(self, path: str) -> dict:
        st = os.stat(path)
        key = (path, st.st_size, st.st_mtime_ns)
        info = self.out_info.get(key)
        if info is None:
            info = probe(path)
            self.out_info[key] = info
        return info

    def _media(self, path: str, info: dict) -> Media:
        st = os.stat(path)
        key = (path, st.st_size, st.st_mtime_ns, info.get('video_index'))
        m = self.media.get(key)
        if m is None:
            m = media_for(path, info)
            self.media[key] = m
        return m

    def _sides(self, job):
        out = self._done_output(job)
        if not out or not job.info:
            return None
        out_info = self._probe_out(out)
        return out, out_info

    def info(self, job_id: str) -> dict | None:
        """compare_info() for a finished job (see .overnight/API.md), or None."""
        try:
            return self._info(self.get_job(job_id))
        except Exception as e:  # noqa: BLE001
            log.warning('compare_info %s failed: %s', job_id, e)
            return None

    def _info(self, job) -> dict | None:
        sides = self._sides(job)
        if not sides or self.urls is None:
            return None
        out, out_info = sides
        src_info = job.info
        audio = job.task == 'audio'
        ver = format(os.stat(out).st_mtime_ns, 'x')
        offset = float(job.trim[0]) if job.trim and job.trim[0] else 0.0
        res = {'mode': 'audio' if audio else 'visual', 'still': False, 'duration': 0.0, 'offset': offset,
               'fps': None, 'frames': None, 'start': None, 'target': size_target(job.task, job.settings)}

        def side(name: str, path: str, info: dict) -> dict:
            d = {'url': self.urls.media_url(job.id, name), 'frame': None, 'size': os.path.getsize(path),
                 'width': None, 'height': None, 'label': _label(info, path, audio), 'playable': True,
                 'transcoded': False}
            if audio:
                if not audio_playable(path, info.get('acodec')):
                    d['url'] = self.urls.media_url(job.id, name + '.flac')
                    d['transcoded'] = True
                    self._start_decode(path, info)
                if info.get('has_cover'):
                    d['frame'] = self.urls.frame_url(job.id, name, ver)
            else:
                d['width'], d['height'] = info.get('width') or None, info.get('height') or None
                d['playable'] = visual_playable(path, info)
                d['frame'] = self.urls.frame_url(job.id, name, ver)
            return d

        res['src'] = side('src', job.path, src_info)
        res['out'] = side('out', out, out_info)
        if audio:
            res['duration'] = float(out_info.get('duration') or 0)
            return res
        om = self._media(out, out_info)
        if om.still:
            res['still'] = True
            return res
        if om.engine == 'pillow':
            times = self._pillow_times(om)
            dur = times[-1] + self._last_delay(om) if times else 0.0
            res['duration'] = round(dur, 4)
            res['frames'] = len(times)
            res['fps'] = round(len(times) / dur, 3) if dur else None
        else:
            res['duration'] = float(out_info.get('duration') or 0)
            res['fps'] = out_info.get('fps')
            res['frames'] = out_info.get('frames') or (
                int(round(res['duration'] * res['fps'])) if res['fps'] and res['duration'] else None)
            res['start'] = self._start_moment(om, res['duration'])
        return res

    def _start_moment(self, om: Media, duration: float) -> float | None:
        """A good first moment to show: the output's keyframe nearest 40 % in, so its first frame decodes
        at once instead of after a whole group of pictures (seconds of decoding on a 1080p60 clip)."""
        if not duration or duration <= 0:
            return None
        try:
            first = self._first(om)
            x = first + duration * 0.4
            a, b = max(om.start, x - 6.0), x + 6.0
            args = [TOOLS.ffprobe, '-v', 'error', '-read_intervals', f'{a:.6f}%{b:.6f}', '-show_entries',
                    'packet=pts_time,flags', '-of', 'csv=p=0']
            if om.stream is not None:
                args[3:3] = ['-select_streams', str(om.stream)]
            r = run(args + [om.path], timeout=30)
            keys = []
            for line in r.stdout.decode('ascii', 'ignore').splitlines():
                f = line.strip().split(',')
                if len(f) > 1 and 'K' in f[1] and 'D' not in f[1]:
                    try:
                        keys.append(float(f[0]) - first)
                    except ValueError:
                        pass
            keys = [k for k in keys if 0 <= k < duration - EPS]
            return round(min(keys, key=lambda k: abs(k - duration * 0.4)), 6) if keys else None
        except Exception as e:  # noqa: BLE001
            log.debug('start moment: %s', e)
            return None

    # ── frames ──
    def frame(self, job_id: str, side: str, t: float, h: int | None = None) -> tuple[bytes, str, dict] | None:
        """(image bytes, mime, extra headers) for one side at output time t, or None. `h` asks for a
        small frame of that height (filmstrip thumbnails) instead of the full-resolution one."""
        h = int(h) if isinstance(h, (int, float)) and 16 <= h <= 1080 else None
        job = self.get_job(job_id)
        if job is None or side not in ('src', 'out') or not job.info:
            return None
        try:
            sides = self._sides(job)
            if not sides:
                return None
            out, out_info = sides
            if job.task == 'audio':
                path, info = (job.path, job.info) if side == 'src' else (out, out_info)
                return self._cover(path, info)
            t = 0.0 if not (t == t) or t in (float('inf'), float('-inf')) else max(0.0, float(t))
            om = self._media(out, out_info)
            sm = self._media(job.path, job.info)
            if om.still or sm.still:
                m = om if side == 'out' else sm
                data, mime = self._render(m, 0.0, None, h)
                return data, mime, {'X-Frame-Time': '0'}
            # The output frame on screen at t…
            out_first = self._first(om)
            times = self._window(om, out_first + t)
            k = displayed_at(times, out_first + t)
            f_out = times[k]
            d = f_out - out_first
            if side == 'out':
                data, mime = self._render(om, f_out, times[k - 1] if k else None, h)
            else:
                # …and the source frame it was made from.
                if k + 1 < len(times):
                    gap = times[k + 1] - f_out
                elif k:
                    gap = f_out - times[k - 1]
                else:
                    gap = 1 / om.fps if om.fps else 0.0
                offset = float(job.trim[0]) if job.trim and job.trim[0] else 0.0
                target = self._anchor(sm, offset) + d + gap / 2
                times = self._window(sm, target)
                j = last_before(times, target)
                data, mime = self._render(sm, times[j], times[j - 1] if j else None, h)
            return data, mime, {'X-Frame-Time': f'{d:.6f}'}
        except Exception as e:  # noqa: BLE001
            log.warning('frame %s/%s at %s failed: %s', job_id, side, t, e)
            return None

    def _first(self, m: Media) -> float:
        if m.first is None:
            if m.engine == 'pillow':
                m.first = 0.0
            else:
                times = self._scan(m, None, m.start + 1.5)
                m.first = times[0] if times else m.start
        return m.first

    def _anchor(self, m: Media, offset: float) -> float:
        """The first source frame at or after the trim start: output frame 0 came from it."""
        first = self._first(m)
        if offset <= 0:
            return first
        x = m.start + offset
        times = self._window(m, x, before=0.5, after=1.0)
        return times[first_from(times, x)]

    def _window(self, m: Media, x: float, before: float = 1.0, after: float = 0.5) -> list[float]:
        if m.engine == 'pillow':
            return self._pillow_times(m)
        times = self._scan(m, x - before, x + after)
        if not times:
            times = grid(self._first(m), m.fps, x - before, x + after)
        return times

    def _scan(self, m: Media, a: float | None, b: float) -> list[float]:
        """Sorted timestamps (seconds, absolute) of the video packets from about a to b."""
        key = (m.key, m.stream, None if a is None else round(a, 3), round(b, 3))
        with self.lock:
            hit = self.scans.get(key)
            if hit is not None:
                self.scans.move_to_end(key)
                return hit
        interval = f'%{b:.6f}' if a is None or a <= m.start + 0.001 else f'{a:.6f}%{b:.6f}'
        args = [TOOLS.ffprobe, '-v', 'error', '-read_intervals', interval, '-show_entries',
                'packet=pts_time,flags', '-of', 'csv=p=0']
        if m.stream is not None:
            args[3:3] = ['-select_streams', str(m.stream)]
        r = run(args + [m.path], timeout=60)
        times = set()
        for line in r.stdout.decode('ascii', 'ignore').splitlines():
            fields = line.strip().split(',')
            if len(fields) > 1 and 'D' in fields[1]:
                continue        # before an edit list's start (stream-copy cuts): decoded, never shown
            try:
                times.add(float(fields[0]))
            except ValueError:
                pass
        out = sorted(times)
        with self.lock:
            self.scans[key] = out
            while len(self.scans) > 256:
                self.scans.popitem(last=False)
        return out

    def _pillow_times(self, m: Media) -> list[float]:
        if m.times is None:
            from PIL import Image
            times, t = [], 0.0
            with Image.open(m.path) as im:
                n = getattr(im, 'n_frames', 1) or 1
                for i in range(n):
                    if i:
                        im.seek(i)
                    if im.format == 'WEBP':
                        im.load()
                    times.append(round(t, 6))
                    t += frame_delay(im.info.get('duration'), im.format) if n > 1 else 0.0
            m.times = times
        return m.times

    def _last_delay(self, m: Media) -> float:
        from PIL import Image
        with Image.open(m.path) as im:
            n = getattr(im, 'n_frames', 1) or 1
            if n > 1:
                im.seek(n - 1)
                if im.format == 'WEBP':
                    im.load()
            return frame_delay(im.info.get('duration'), im.format) if n > 1 else 0.0

    def _render(self, m: Media, t: float, prev: float | None, h: int | None = None) -> tuple[bytes, str]:
        cap = min(h, m.cap) if h else m.cap
        key = (m.key, m.stream, 'still' if m.still else round(t, 6), cap)
        hit = self.frames.get(key)
        if hit:
            return hit
        with self.lock:
            ev = self.inflight.get(key)
            mine = ev is None
            if mine:
                ev = self.inflight[key] = threading.Event()
        if not mine:                       # the same frame is being made right now
            ev.wait(90)
            hit = self.frames.get(key)
            if hit:
                return hit
        try:
            with self.render_slots:
                if m.engine == 'pillow':
                    res = self._pillow_frame(m, t, cap)
                else:
                    res = self._ffmpeg_frame(m, t, prev, cap)
            self.frames.put(key, res)
            return res
        finally:
            if mine:
                with self.lock:
                    self.inflight.pop(key, None)
                ev.set()

    def _pillow_frame(self, m: Media, t: float, cap: int) -> tuple[bytes, str]:
        from PIL import Image, ImageOps
        with Image.open(m.path) as im:
            if not m.still:
                idx = displayed_at(self._pillow_times(m), t)
                if idx:
                    im.seek(idx)
            else:
                im = ImageOps.exif_transpose(im)
            icc = im.info.get('icc_profile')
            alpha = im.mode in ('RGBA', 'LA', 'PA', 'RGBa', 'La') or 'transparency' in im.info
            frame = im.convert('RGBA' if alpha else 'RGB')
        if frame.height > cap:
            frame = frame.resize((max(1, round(frame.width * cap / frame.height)), cap), Image.LANCZOS)
        return _encode(frame, icc)

    def _ffmpeg_frame(self, m: Media, t: float, prev: float | None, cap: int) -> tuple[bytes, str]:
        args = [TOOLS.ffmpeg, '-hide_banner', '-v', 'error', '-nostdin']
        vf = []
        if not m.still:
            at = seek_point(t, prev)
            # The frame is picked by its own timestamp (-copyts keeps them as ffprobe reports
            # them), so the seek only says where decoding starts: the keyframe at or before a hair
            # past the frame, which is the frame itself when it is a keyframe (one frame to decode,
            # not a whole group of pictures). -noaccurate_seek keeps ffmpeg from dropping frames
            # before -ss itself. Containers without an index can seek past that keyframe, and the
            # decoder then skips to the next one, so those start a few seconds earlier.
            pre = PREROLL if Path(m.path).suffix.lower() in UNINDEXED else 0.0
            ss = t + 0.0005 - m.start - pre
            args += ['-copyts', '-noaccurate_seek']
            if ss > 0.0005:
                args += ['-ss', f'{ss:.6f}']
            vf.append(f"select='gte(t\\,{at:.6f})'")
        args += ['-i', m.path]
        if m.stream is not None:
            args += ['-map', f'0:{m.stream}']
        if m.height and m.height > cap:
            vf.append(f'scale=-2:{cap}:flags=lanczos')
        vf.append('format=rgba' if m.alpha else 'format=rgb24')
        args += ['-frames:v', '1', '-an', '-sn', '-dn', '-vf', ','.join(vf),
                 '-c:v', 'png', '-compression_level', '3', '-f', 'image2pipe', '-']
        r = run(args, timeout=90)
        if r.returncode != 0 or not r.stdout:
            raise RuntimeError(r.stderr.decode('utf-8', 'replace').strip()[-300:] or 'no frame')
        data = r.stdout
        if len(data) > PNG_LIMIT:
            from PIL import Image
            with Image.open(io.BytesIO(data)) as im:
                return _encode(im.convert('RGBA' if m.alpha else 'RGB'))
        return data, 'image/png'

    def _cover(self, path: str, info: dict) -> tuple[bytes, str, dict] | None:
        if not info.get('has_cover') or info.get('cover_index') is None:
            return None
        st = os.stat(path)
        key = ((path, st.st_size, st.st_mtime_ns), 'cover')
        hit = self.frames.get(key)
        if hit:
            return hit[0], hit[1], {}
        r = run([TOOLS.ffmpeg, '-hide_banner', '-v', 'error', '-nostdin', '-i', path,
                 '-map', f'0:{info["cover_index"]}', '-c', 'copy', '-frames:v', '1', '-f', 'image2pipe', '-'],
                timeout=30)
        if r.returncode != 0 or not r.stdout:
            return None
        res = (r.stdout, _sniff(r.stdout))
        self.frames.put(key, res)
        return res[0], res[1], {}

    # ── playable media ──
    def media_path(self, job_id: str, which: str) -> str | None:
        """File behind /media/<token>/<id>[/<which>]: the job's source, its finished output, or
        a decoded FLAC of either (src.flac / out.flac) for A/B in WebView2."""
        job = self.get_job(job_id)
        if job is None:
            return None
        if which == 'src':
            return job.path
        out = self._done_output(job)
        if which == 'out':
            return out
        if which in ('src.flac', 'out.flac') and job.info:
            if which == 'src.flac':
                path, info = job.path, job.info
            else:
                if not out:
                    return None
                path, info = out, self._probe_out(out)
            entry = self._start_decode(path, info)
            if entry and entry.done.wait(300) and entry.ok:
                entry.used = time.time()
                return str(entry.path)
        return None

    def _tmpdir(self) -> Path:
        if self._tmp is None:
            self._tmp = Path(tempfile.mkdtemp(prefix='converter-ab-'))
        return self._tmp

    def _start_decode(self, path: str, info: dict) -> _Decode | None:
        try:
            st = os.stat(path)
        except OSError:
            return None
        key = (path, st.st_size, st.st_mtime_ns)
        with self.lock:
            if self._closed:
                return None
            entry = self.decodes.get(key)
            if entry is not None:
                return entry
            self._decode_no += 1
            name = f'ab-{self._decode_no:04d}.flac'
            entry = self.decodes[key] = _Decode(self._tmpdir() / name)
            self._evict_decodes()
        threading.Thread(target=self._decode, args=(path, info, entry), daemon=True, name='ab-decode').start()
        return entry

    def _decode(self, path: str, info: dict, entry: _Decode):
        try:
            args = [TOOLS.ffmpeg, '-hide_banner', '-v', 'error', '-nostdin', '-y', '-i', path,
                    '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-c:a', 'flac', '-compression_level', '0']
            sr = info.get('sample_rate') or 0
            if sr > 192000:                    # DSD decodes to 352.8 kHz and up
                args += ['-ar', '88200' if sr % 44100 == 0 else '96000']
            part = entry.path.with_suffix('.part.flac')
            import subprocess
            # Popen, not run(): close() kills it, so quitting mid-decode leaves no ffmpeg behind.
            proc = subprocess.Popen(args + [str(part)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.PIPE, creationflags=popen_flags(True))
            with self.lock:
                entry.proc = proc
                closed = self._closed
            if closed:
                proc.kill()
            try:
                _, err = proc.communicate(timeout=900)
            except subprocess.TimeoutExpired:
                proc.kill()
                _, err = proc.communicate()
            if proc.returncode == 0 and part.is_file():
                os.replace(part, entry.path)
                entry.ok = True
            else:
                log.warning('A/B decode of %s failed: %s', path, (err or b'').decode('utf-8', 'replace')[-300:])
                part.unlink(missing_ok=True)
        except Exception as e:  # noqa: BLE001
            log.warning('A/B decode of %s failed: %s', path, e)
        finally:
            entry.done.set()

    def _evict_decodes(self):
        done = [(e.used, k) for k, e in self.decodes.items() if e.done.is_set()]
        while len(self.decodes) > KEEP_DECODED and done:
            done.sort()
            _, k = done.pop(0)
            e = self.decodes.pop(k)
            try:
                e.path.unlink(missing_ok=True)
            except OSError:
                pass                       # still being streamed; the folder goes at exit

    def close(self):
        with self.lock:
            self._closed = True
            procs = [e.proc for e in self.decodes.values() if e.proc is not None]
        for p in procs:
            try:
                if p.poll() is None:
                    p.kill()
                    p.wait(5)
            except Exception:  # noqa: BLE001
                pass
        if self._tmp is not None:
            shutil.rmtree(self._tmp, ignore_errors=True)


def _sweep_stale():
    """Remove A/B folders a crashed session left behind (older than a day)."""
    try:
        root = Path(tempfile.gettempdir())
        cutoff = time.time() - 86400
        for d in root.glob('converter-ab-*'):
            try:
                if d.is_dir() and d.stat().st_mtime < cutoff:
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass
    except Exception:
        pass
