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

from . import recording
from .export import thumbnail
from .jobs import Jobs
from .media import SR, decode, detect_clicks
from .recording import RECORDING_TYPES
from .store import Conflict, InvalidInput, NotFound, Store, boolean, check_id, new_id, number, obj, text

log = logging.getLogger(__name__)

WEB_DIR = Path(__file__).resolve().parent.parent / 'web'
MAX_JSON = 1024 * 1024
MAX_MEDIA = 2 * 1024**3
# Recordings arrive in pieces, so only the disk limits how long one can be.
MAX_RECORDING = 64 * 1024**3
MAX_CHUNK = 64 * 1024**2
CHUNK = 1 << 16

IMPORT_TYPES = ('mp3', 'wav', 'm4a', 'flac')
TAKE_FILES = {'video': 'video.mp4', 'audio': 'audio.wav', 'peaks': 'peaks.json'}
EXPORT_NAME = re.compile(r'[\w\- ]{1,140}\.(mp4|wav)')
PNG_DATA_URL = 'data:image/png;base64,'

Query = dict[str, list[str]]


class HttpError(Exception):
    def __init__(self, code: int, message: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra or {}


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


def recording_latency(store: Store, project: dict[str, Any], devices: str | None = None) -> float:
    """The delay to take off a new recording: the calibration of the devices in use (`devices`, as the page
    names the input and output), or the last one made if they have none, plus the project's fine-tune."""
    settings = store.settings()
    calibration = settings['calibrations'].get(devices or '') or settings['calibration'] or {}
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
            self._json(e.code, {'error': e.message, **e.extra})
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
                store.discard_marked()
                projects = sorted(
                    (p.summary() for p in store.projects()), key=lambda p: p['updated'], reverse=True
                )
                self._json(200, projects)
            case ['projects', pid]:
                self._json(200, store.project(pid).payload())
            case ['projects', pid, 'thumbnail']:
                path = thumbnail(store.project(pid))
                if path is None:
                    raise NotFound('thumbnail')
                self._file(path, 'no-cache')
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
            case ['api', 'projects', pid, 'duplicate']:
                copy = store.duplicate(pid)
                recording.resume_conversions(store, self.server.jobs, copy)
                self._json(201, copy.summary())
            case ['api', 'projects', pid, 'discard']:
                later = query.get('later', [''])[0] == '1'
                self._json(200, {'discarded': store.discard_if_empty(pid, later)})
            case ['api', 'projects', pid, 'open']:
                store.keep(pid)
                recording.recover(store, self.server.jobs, store.project(pid))
                store.clean_up(pid)
                self._json(200, store.project(pid).payload())
            case ['api', 'projects', pid, 'takes']:
                self._json(201, self._start_recording(pid, obj(self._json_body(), 'take')))
            case ['api', 'projects', pid, 'takes', tid, 'append', ('capture' | 'recording') as part]:
                self._json(200, self._append(pid, tid, part, query))
            case ['api', 'projects', pid, 'takes', tid, 'copy']:
                copy_id = store.copy_take(pid, check_id(tid, 'take id'))
                self._json(201, {'takeId': copy_id, 'take': store.project(pid).take(copy_id)})
            case ['api', 'projects', pid, 'takes', tid, 'finish']:
                self._json(200, self._finish_recording(pid, tid))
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
            case ['api', 'calibration']:
                self._json(200, self._save_calibration(obj(self._json_body(), 'calibration')))
            case ['api', 'projects', pid]:
                self._json(200, store.update(pid, obj(self._json_body(), 'project')))
            case _:
                return False
        return True

    def _delete(self, parts: list[str], _: Query) -> bool:
        match parts:
            case ['api', 'projects', pid]:
                self.server.store.delete(pid)
                self._json(200, {'ok': True})
            case ['api', 'projects', pid, 'export', job_id]:
                job = self.server.jobs.get(check_id(job_id, 'job id'))
                if job is None or job.project_id != self.server.store.project(pid).id or job.kind != 'export':
                    raise NotFound(job_id)
                if self.server.jobs.cancel(job) and job.params.get('labelsDir'):
                    shutil.rmtree(job.params['labelsDir'], ignore_errors=True)
                self._json(200, job.public())
            case _:
                return False
        return True

    # --- actions

    def _start_recording(self, pid: str, body: dict[str, Any]) -> dict[str, Any]:
        """Register a recording as it starts, so its audio and video can be sent while it's being made.

        recordStart is the timeline position of the first recorded sample (negative during a count-in);
        recordFrom is where the recording should begin on the timeline (after the count-in). With a loop
        (recordFrom to loop.end), each time round it becomes a version of the track (see place_take).
        """
        store = self.server.store
        track_id = check_id(body.get('trackId'), 'track id')
        record_start = number(body.get('recordStart'), 'recording start', -60, 6 * 3600)
        record_from = number(body.get('recordFrom'), 'recording position', 0, 6 * 3600)
        has_video = boolean(body.get('hasVideo'), 'has video')
        media_start = number(body.get('mediaStart', 0), 'camera start', -60, 60)
        sample_rate = int(number(body.get('sampleRate', 48000), 'sample rate', 8000, 192000))
        mime_type = str(body.get('mimeType') or 'video/webm').split(';')[0].strip()
        if mime_type not in RECORDING_TYPES:
            raise HttpError(415, 'unsupported recording format')
        if record_from < record_start:
            raise InvalidInput('recording position is before the recording start')
        loop = None
        if body.get('loop') is not None:
            end = obj(body['loop'], 'loop').get('end')
            loop = {'start': record_from, 'end': number(end, 'loop end', record_from + 0.25, 6 * 3600)}
        project = store.project(pid)
        data = project.read()
        if not any(t['id'] == track_id for t in data['tracks']):
            raise InvalidInput('unknown track')
        devices = text(body['devices'], 'devices', 300) if body.get('devices') else None
        latency = recording_latency(store, data, devices)
        # The recording is heard `latency` seconds late, so sample s belongs at recordStart + s - latency.
        placement = {'start': record_from, 'offset': record_from - (record_start - latency), 'length': None}
        info = {
            'kind': 'recording',
            'status': 'recording',
            'track': track_id,
            'placement': placement,
            'hasVideo': has_video,
            'mimeType': mime_type,
            'sampleRate': sample_rate,
            'duration': None,
            'latency': latency,
            'recordStart': record_start,
            'mediaStart': media_start,
            'loop': loop,
            'error': None,
        }
        return {'takeId': store.create_take(pid, info)}

    def _append(self, pid: str, tid: str, part: str, query: Query) -> dict[str, Any]:
        store = self.server.store
        project = store.project(pid)
        try:
            at = int(query.get('at', [''])[0])
        except ValueError:
            raise InvalidInput('at must be a byte position') from None
        if at < 0:
            raise InvalidInput('at must be a byte position')
        data = self.rfile.read(self._length(MAX_CHUNK))
        try:
            size = recording.append(store, project, tid, part, at, data, MAX_RECORDING)
        except recording.AppendRejected as e:
            raise HttpError(409, str(e), {'size': e.size}) from None
        return {'size': size}

    def _finish_recording(self, pid: str, tid: str) -> dict[str, Any]:
        store = self.server.store
        recording.finish(store, self.server.jobs, pid, tid)
        project = store.project(pid)
        return {'take': project.take(tid), 'project': project.payload()}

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
        if body.get('range') is not None:
            span = obj(body['range'], 'range')
            start = number(span.get('start'), 'range start', 0, 6 * 3600)
            end = number(span.get('end'), 'range end', start + 0.25, 6 * 3600)
            params['range'] = {'start': start, 'end': end}
        labels = obj(body.get('labels', {}), 'labels')
        if labels:
            # The page draws the track-name labels, so the export doesn't depend on ffmpeg's font support.
            # All checked before anything is written, so a bad one leaves no files behind.
            pngs = {}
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
                pngs[track_id] = png
            folder = store.root / 'tmp' / f'labels-{new_id()}'
            folder.mkdir(parents=True)
            for track_id, png in pngs.items():
                (folder / f'{track_id}.png').write_bytes(png)
            params['labelsDir'] = str(folder)
        span = params.get('range')
        target = (
            kind + ('-separate' if separate else '') + (f'-{span["start"]}-{span["end"]}' if span else '')
        )
        job = self.server.jobs.submit('export', project.id, target, **params)
        # The same export was already waiting or running: it has labels of its own.
        if params.get('labelsDir') and job.params.get('labelsDir') != params['labelsDir']:
            shutil.rmtree(params['labelsDir'], ignore_errors=True)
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

    def _save_calibration(self, body: dict[str, Any]) -> dict[str, Any]:
        calibration = {
            'seconds': number(body.get('seconds'), 'latency', 0, 1),
            'spreadMs': number(body.get('spreadMs'), 'latency spread', 0, 1000),
            'clicks': int(number(body.get('clicks'), 'click count', 1, 1000)),
            'browser': text(body.get('browser'), 'browser', 200),
            'measured': text(body.get('measured'), 'date', 40),
        }
        devices = text(body['devices'], 'devices', 300) if body.get('devices') else None
        if devices:
            calibration['devices'] = devices
        store = self.server.store
        with store.lock:
            settings = store.settings()
            # The last one made is used for devices that have none of their own.
            settings['calibration'] = calibration
            if devices:
                settings['calibrations'][devices] = calibration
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
        if self.command != 'HEAD':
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
