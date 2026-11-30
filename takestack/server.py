from __future__ import annotations

import base64
import json
import logging
import mimetypes
import re
import shutil
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from .jobs import Jobs
from .media import SR, decode, detect_clicks
from .store import Conflict, InvalidInput, NotFound, Store, boolean, check_id, new_id, number, obj, text

log = logging.getLogger(__name__)

WEB_DIR = Path(__file__).resolve().parent.parent / 'web'
MAX_JSON = 1024 * 1024
MAX_MEDIA = 2 * 1024**3
CHUNK = 1 << 16

RECORDING_TYPES = {'video/webm': 'webm', 'video/mp4': 'mp4', 'audio/webm': 'webm', 'audio/mp4': 'mp4'}
IMPORT_TYPES = ('mp3', 'wav', 'm4a', 'flac')
TAKE_FILES = {'video': 'video.mp4', 'audio': 'audio.wav', 'peaks': 'peaks.json'}
EXPORT_NAME = re.compile(r'[\w\- ]{1,140}\.(mp4|wav)')
PNG_DATA_URL = 'data:image/png;base64,'

Query = dict[str, list[str]]


class HttpError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class App(ThreadingHTTPServer):
    daemon_threads = True
    # The page requests many modules at once; the default backlog of 5 drops connections.
    request_queue_size = 128

    def __init__(
        self,
        address: tuple[str, int],
        store: Store,
        jobs: Jobs,
        web_dir: Path = WEB_DIR,
        status: Callable[[], dict[str, Any]] = dict,
    ) -> None:
        super().__init__(address, Handler)
        self.store = store
        self.jobs = jobs
        self.web_dir = web_dir.resolve()
        self.status = status


BROWSERS = ('chrome', 'firefox', 'other')


def recording_latency(store: Store, project: dict[str, Any], browser: str) -> float:
    """Browsers have different delays on the same laptop, so each has its own calibration."""
    calibration = store.settings().get('calibration', {}).get(browser) or {}
    return float(calibration.get('seconds', 0.0)) + project['latencyAdjustMs'] / 1000


class Handler(BaseHTTPRequestHandler):
    server: App
    protocol_version = 'HTTP/1.1'

    def log_message(self, format: str, *args: Any) -> None:
        log.debug('%s %s', self.address_string(), format % args)

    def do_GET(self) -> None:
        self._dispatch(self._get)

    def do_HEAD(self) -> None:
        self._dispatch(self._get)

    def do_POST(self) -> None:
        self._dispatch(self._post)

    def do_PUT(self) -> None:
        self._dispatch(self._put)

    def do_DELETE(self) -> None:
        self._dispatch(self._delete)

    def _dispatch(self, handler: Callable[[list[str], Query], bool]) -> None:
        try:
            url = urlparse(self.path)
            parts = [unquote(p) for p in url.path.strip('/').split('/')]
            if not handler(parts, parse_qs(url.query)):
                raise NotFound(self.path)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as e:
            # The request body may be unread, so don't reuse this connection for another request.
            self.close_connection = True
            self._error(e)

    def _error(self, e: Exception) -> None:
        if isinstance(e, HttpError):
            self._json(e.code, {'error': e.message})
        elif isinstance(e, Conflict):
            self._json(409, {'error': str(e), 'project': e.current})
        elif isinstance(e, InvalidInput):
            self._json(400, {'error': str(e)})
        elif isinstance(e, (NotFound, FileNotFoundError)):
            self._json(404, {'error': 'not found'})
        else:
            log.exception('unhandled error for %s %s', self.command, self.path, exc_info=e)
            self._json(500, {'error': 'server error'})

    # --- routes

    def _get(self, parts: list[str], _: Query) -> bool:
        store = self.server.store
        if parts[0] != 'api':
            self._static(parts)
            return True
        match parts[1:]:
            case ['status']:
                self._json(200, self.server.status())
            case ['settings']:
                self._json(200, store.settings())
            case ['projects']:
                projects = sorted(
                    (p.summary() for p in store.projects()), key=lambda p: p['updated'], reverse=True
                )
                self._json(200, projects)
            case ['projects', pid]:
                self._json(200, store.project(pid).payload())
            case ['projects', pid, 'takes', tid]:
                self._json(200, store.project(pid).take(tid))
            case ['projects', pid, 'takes', tid, kind] if kind in TAKE_FILES:
                cache = 'no-cache' if kind == 'peaks' else 'private, max-age=86400'
                self._file(store.project(pid).take_dir(tid) / TAKE_FILES[kind], cache)
            case ['projects', pid, 'export', job_id]:
                job = self.server.jobs.get(check_id(job_id, 'job id'))
                if job is None or job.project_id != store.project(pid).id or job.kind != 'export':
                    raise NotFound(job_id)
                self._json(200, job.public())
            case ['projects', pid, 'exports']:
                folder = store.project(pid).exports_dir
                files = (
                    [f for f in folder.iterdir() if EXPORT_NAME.fullmatch(f.name)] if folder.is_dir() else []
                )
                files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
                self._json(
                    200, [{'file': f.name, 'url': f'/api/projects/{pid}/exports/{f.name}'} for f in files]
                )
            case ['projects', pid, 'exports', name] if EXPORT_NAME.fullmatch(name):
                self._file(store.project(pid).exports_dir / name, 'no-cache', download=True)
            case _:
                return False
        return True

    def _post(self, parts: list[str], query: Query) -> bool:
        store = self.server.store
        match parts:
            case ['api', 'projects']:
                project = store.create(obj(self._json_body(), 'project'))
                self._json(201, project.payload())
            case ['api', 'projects', pid, 'open']:
                store.clean_up(pid)
                self._json(200, store.project(pid).payload())
            case ['api', 'projects', pid, 'takes']:
                self._json(201, self._new_take(pid, obj(self._json_body(), 'take')))
            case ['api', 'projects', pid, 'import']:
                self._json(201, self._import(pid, query))
            case ['api', 'projects', pid, 'export']:
                self._json(202, self._export(pid, obj(self._json_body(), 'export')))
            case ['api', 'calibrate']:
                self._json(200, self._calibrate(query))
            case _:
                return False
        return True

    def _put(self, parts: list[str], _: Query) -> bool:
        store = self.server.store
        match parts:
            case ['api', 'calibration', browser] if browser in BROWSERS:
                self._json(200, self._save_calibration(browser, obj(self._json_body(), 'calibration')))
            case ['api', 'projects', pid]:
                self._json(200, store.update(pid, obj(self._json_body(), 'project')))
            case ['api', 'projects', pid, 'takes', tid, ('recording' | 'capture') as part]:
                self._json(200, self._upload(pid, tid, part))
            case _:
                return False
        return True

    def _delete(self, parts: list[str], _: Query) -> bool:
        match parts:
            case ['api', 'projects', pid]:
                self.server.store.delete(pid)
                self._json(200, {'ok': True})
            case _:
                return False
        return True

    # --- actions

    def _new_take(self, pid: str, body: dict[str, Any]) -> dict[str, Any]:
        """Register a recording before its files are uploaded and place it on the timeline.

        recordStart is the timeline position of the first recorded sample (negative during a count-in);
        recordFrom is where the recording should begin on the timeline (after the count-in).
        """
        store = self.server.store
        track_id = check_id(body.get('trackId'), 'track id')
        record_start = number(body.get('recordStart'), 'recording start', -60, 6 * 3600)
        record_from = number(body.get('recordFrom'), 'recording position', 0, 6 * 3600)
        has_video = boolean(body.get('hasVideo'), 'has video')
        media_start = number(body.get('mediaStart', 0), 'camera start', -60, 60)
        duration = body.get('duration')
        duration = None if duration is None else number(duration, 'recording length', 0, 6 * 3600)
        browser = body.get('browser')
        if browser not in BROWSERS:
            raise InvalidInput('browser must be chrome, firefox or other')
        if record_from < record_start:
            raise InvalidInput('recording position is before the recording start')
        project = store.project(pid)
        latency = recording_latency(store, project.read(), browser)
        # The recording is heard `latency` seconds late, so sample s belongs at recordStart + s - latency.
        start = record_from
        offset = start - (record_start - latency)
        info = {
            'kind': 'recording',
            'status': 'uploading',
            'hasVideo': has_video,
            'duration': None,
            'latency': latency,
            'browser': browser,
            'recordStart': record_start,
            'mediaStart': media_start,
            'uploaded': [],
            'error': None,
        }
        # Where the recording ends on the timeline, so it can go into the track's take as a piece.
        until = None if duration is None else record_start + duration - latency
        first = {'start': start, 'offset': offset, 'length': None}
        take_id = store.add_take(pid, track_id, info, first, until)
        return {'takeId': take_id, 'project': project.payload()}

    def _upload(self, pid: str, tid: str, part: str) -> dict[str, Any]:
        store = self.server.store
        project = store.project(pid)
        info = project.take(tid)
        if info['kind'] != 'recording' or info['status'] != 'uploading':
            raise HttpError(409, 'this take is not waiting for an upload')
        ctype = self.headers.get('Content-Type', '').split(';')[0].strip()
        if part == 'capture':
            if ctype != 'audio/wav':
                raise HttpError(415, 'the captured audio must be a WAV file')
            name = 'capture.wav'
        else:
            if ctype not in RECORDING_TYPES:
                raise HttpError(415, 'unsupported recording format')
            name = f'original.{RECORDING_TYPES[ctype]}'
        self._save_body(project.take_dir(tid) / name, MAX_MEDIA)
        with store.lock:
            info = project.take(tid)
            uploaded = sorted({*info['uploaded'], part})
            done = set(uploaded) == {'capture', 'recording'}
            info = store.update_take(
                pid, tid, uploaded=uploaded, status='processing' if done else 'uploading'
            )
        if done:
            self.server.jobs.submit('convert', project.id, tid)
        return info

    def _import(self, pid: str, query: Query) -> dict[str, Any]:
        store = self.server.store
        name = text(query.get('name', [''])[0], 'file name', 200)
        ext = name.rsplit('.', 1)[-1].lower() if '.' in name else ''
        if ext not in IMPORT_TYPES:
            raise HttpError(415, 'only MP3, WAV, M4A and FLAC files can be imported')
        track_id = check_id(query.get('trackId', [''])[0], 'track id')
        project = store.project(pid)
        info = {
            'kind': 'import',
            'status': 'uploading',
            'name': name.rsplit('.', 1)[0][:100],
            'hasVideo': False,
            'duration': None,
            'error': None,
        }
        take_id = store.add_take(pid, track_id, info, {'start': 0.0, 'offset': 0.0, 'length': None})
        try:
            self._save_body(project.imports_dir / f'{take_id}.{ext}', MAX_MEDIA)
        except Exception:
            store.update_take(pid, take_id, status='error', error='upload failed')
            raise
        store.update_take(pid, take_id, status='processing', original=f'{take_id}.{ext}')
        self.server.jobs.submit('convert', project.id, take_id)
        return {'takeId': take_id, 'project': project.payload()}

    def _export(self, pid: str, body: dict[str, Any]) -> dict[str, Any]:
        store = self.server.store
        project = store.project(pid)
        kind = body.get('kind')
        if kind not in ('video', 'audio'):
            raise InvalidInput('export kind must be video or audio')
        separate = boolean(body.get('separate', False), 'separate tracks')
        params: dict[str, Any] = {'format': kind, 'separate': separate}
        labels = obj(body.get('labels', {}), 'labels')
        if labels:
            # The page draws the track-name labels, so the export doesn't depend on ffmpeg's font support.
            folder = store.root / 'tmp' / f'labels-{new_id()}'
            folder.mkdir(parents=True)
            for track_id, data in labels.items():
                check_id(track_id, 'track id')
                if not isinstance(data, str) or not data.startswith(PNG_DATA_URL):
                    raise InvalidInput('labels must be PNG images')
                try:
                    png = base64.b64decode(data[len(PNG_DATA_URL) :], validate=True)
                except ValueError:
                    raise InvalidInput('labels must be PNG images') from None
                if not png.startswith(b'\x89PNG\r\n\x1a\n'):
                    raise InvalidInput('labels must be PNG images')
                (folder / f'{track_id}.png').write_bytes(png)
            params['labelsDir'] = str(folder)
        job = self.server.jobs.submit(
            'export', project.id, f'{kind}-separate' if separate else kind, **params
        )
        return job.public()

    def _calibrate(self, query: Query) -> dict[str, Any]:
        """Measure the delay in a recording of played clicks. `times` are when each click was played,
        in seconds from the start of the recording."""
        try:
            times = [float(t) for t in query.get('times', [''])[0].split(',')]
        except ValueError:
            raise InvalidInput('times must be numbers') from None
        if not 1 <= len(times) <= 200 or not all(0 <= t <= 120 for t in times):
            raise InvalidInput('between 1 and 200 click times, within 2 minutes')
        if self.headers.get('Content-Type', '').split(';')[0].strip() != 'audio/wav':
            raise HttpError(415, 'the recording must be a WAV file')
        tmp_dir = self.server.store.root / 'tmp'
        tmp_dir.mkdir(exist_ok=True)
        path = tmp_dir / f'calibration-{new_id()}.wav'
        try:
            self._save_body(path, 100 * 1024 * 1024)
            return detect_clicks(decode(path), SR, times)
        finally:
            path.unlink(missing_ok=True)

    def _save_calibration(self, browser: str, body: dict[str, Any]) -> dict[str, Any]:
        def optional(key: str, what: str) -> float | None:
            return None if body.get(key) is None else number(body.get(key), what, 0, 10_000)

        calibration = {
            'seconds': number(body.get('seconds'), 'latency', 0, 1),
            'spreadMs': number(body.get('spreadMs'), 'latency spread', 0, 1000),
            'clicks': int(number(body.get('clicks'), 'click count', 1, 1000)),
            'browser': text(body.get('browser'), 'browser', 200),
            'measured': text(body.get('measured'), 'date', 40),
            # Details the browser reports, kept to understand delays that change between sessions.
            'micOpenSeconds': optional('micOpenSeconds', 'microphone open time'),
            'outputLatencyMs': optional('outputLatencyMs', 'output latency'),
            'baseLatencyMs': optional('baseLatencyMs', 'base latency'),
        }
        store = self.server.store
        with store.lock:
            settings = store.settings()
            settings.setdefault('calibration', {})[browser] = calibration
            store.save_settings(settings)
        return settings

    # --- plumbing

    def _length(self, limit: int) -> int:
        length = self.headers.get('Content-Length')
        if length is None or not length.isdigit():
            raise HttpError(411, 'Content-Length required')
        if int(length) > limit:
            raise HttpError(413, 'file too large')
        return int(length)

    def _json_body(self) -> Any:
        data = self.rfile.read(self._length(MAX_JSON))
        try:
            return json.loads(data)
        except ValueError:
            raise HttpError(400, 'invalid JSON') from None

    def _save_body(self, path: Path, limit: int) -> None:
        left = self._length(limit)
        if left == 0:
            raise InvalidInput('the file is empty')
        tmp = path.with_name(f'.{path.name}.part')
        try:
            with tmp.open('wb') as f:
                while left > 0:
                    chunk = self.rfile.read(min(CHUNK, left))
                    if not chunk:
                        raise HttpError(400, 'upload was cut off')
                    f.write(chunk)
                    left -= len(chunk)
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)

    def _json(self, code: int, body: Any) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        if self.close_connection:
            self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(data)

    def _static(self, parts: list[str]) -> None:
        root = self.server.web_dir
        path = (root / '/'.join(parts)).resolve()
        if path.is_dir():
            path = path / 'index.html'
        if root not in path.parents:
            raise NotFound(self.path)
        self._file(path, cache='no-cache')

    def _file(self, path: Path, cache: str, download: bool = False) -> None:
        if not path.is_file():
            raise NotFound(str(path))
        size = path.stat().st_size
        start, end = 0, size - 1
        match = re.fullmatch(r'bytes=(\d*)-(\d*)', self.headers.get('Range', ''))
        ranged = bool(match and (match[1] or match[2]))
        if match and ranged:
            if match[1]:
                start = int(match[1])
                end = min(int(match[2]) if match[2] else end, size - 1)
            else:
                start = max(0, size - int(match[2]))
            if start > end:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{size}')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
        ctype = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
            ctype += '; charset=utf-8'
        self.send_response(206 if ranged else 200)
        self.send_header('Content-Type', ctype)
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Cache-Control', cache)
        if download:
            self.send_header('Content-Disposition', f'attachment; filename="{path.name}"')
        if ranged:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        if self.command == 'HEAD':
            return
        with path.open('rb') as f:
            f.seek(start)
            shutil.copyfileobj(_Limited(f, end - start + 1), self.wfile, CHUNK)


class _Limited:
    def __init__(self, f: Any, left: int) -> None:
        self.f = f
        self.left = left

    def read(self, n: int = -1) -> bytes:
        if self.left <= 0:
            return b''
        n = self.left if n < 0 else min(n, self.left)
        data = self.f.read(n)
        self.left -= len(data)
        return data
