from __future__ import annotations

import hashlib
import json
import math
import os
import re
import secrets
import shutil
import threading
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

FORMAT = 1
MAX_TRACKS = 8
MAX_CLIPS = 1000
# Every recording on a track is kept as a take of its own (D27), so a busy track has many.
MAX_TAKES = 1000
MAX_SECONDS = 6 * 3600
ID_RE = re.compile(r'[0-9a-f]{12}')
# Takes still uploading or converting are only cleaned up once this old (e.g. abandoned uploads).
STALE_AFTER = timedelta(days=1)
# Takes nothing uses any more are deleted this long after it was first noticed.
KEEP_UNUSED = timedelta(days=7)

# Bars played before the playhead when recording, so the musician comes in in time.
DEFAULT_PRE_ROLL = 1
DEFAULT_CLICK = {'enabled': True, 'volume': 0.7, 'countIn': False}
DEFAULT_MONITOR = {'enabled': False, 'volume': 0.8}
# Stopping a loop recording this soon before the end of a time round still counts it as whole.
PASS_SLACK = 0.05
# In the folder of an empty project whose tab was closed: it's deleted when the projects are next listed.
DISCARD_MARK = '.discard'
# Times round a loop kept as versions; the earlier ones are dropped, so a long loop recording stays saveable.
MAX_PASSES = 50


class NotFound(Exception):
    pass


class InvalidInput(ValueError):
    pass


class Conflict(Exception):
    def __init__(self, current: dict[str, Any]) -> None:
        super().__init__('project was changed elsewhere')
        self.current = current


def new_id() -> str:
    return secrets.token_hex(6)


def now() -> str:
    return datetime.now(UTC).isoformat(timespec='seconds')


def check_id(value: object, what: str = 'id') -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise InvalidInput(f'invalid {what}')
    return value


def write_json(path: Path, data: object) -> None:
    tmp = path.with_name(f'.{path.name}.{secrets.token_hex(4)}.tmp')
    try:
        with tmp.open('w') as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        raise NotFound(str(path)) from None


def number(value: object, what: str, lo: float, hi: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise InvalidInput(f'{what} must be a number')
    if not lo <= value <= hi:
        raise InvalidInput(f'{what} must be between {lo} and {hi}')
    return float(value)


def integer(value: object, what: str, lo: int, hi: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidInput(f'{what} must be a whole number')
    if not lo <= value <= hi:
        raise InvalidInput(f'{what} must be between {lo} and {hi}')
    return value


def boolean(value: object, what: str) -> bool:
    if not isinstance(value, bool):
        raise InvalidInput(f'{what} must be true or false')
    return value


def text(value: object, what: str, max_len: int = 100) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InvalidInput(f'{what} must not be empty')
    value = ' '.join(value.split())
    if len(value) > max_len:
        raise InvalidInput(f'{what} is too long')
    return value


def obj(value: object, what: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise InvalidInput(f'{what} must be an object')
    return value


def lst(value: object, what: str, max_len: int) -> list[Any]:
    if not isinstance(value, list):
        raise InvalidInput(f'{what} must be a list')
    if len(value) > max_len:
        raise InvalidInput(f'too many {what}')
    return value


def time_signature(value: object) -> list[int]:
    sig = lst(value, 'time signature', 2)
    if len(sig) != 2:
        raise InvalidInput('time signature must be two numbers')
    beats = integer(sig[0], 'beats per bar', 1, 16)
    unit = integer(sig[1], 'beat unit', 1, 16)
    if unit not in (2, 4, 8, 16):
        raise InvalidInput('beat unit must be 2, 4, 8 or 16')
    return [beats, unit]


def click(value: object) -> dict[str, Any]:
    c = obj(value, 'click')
    return {
        'enabled': boolean(c.get('enabled'), 'click on/off'),
        'volume': number(c.get('volume'), 'click volume', 0, 1),
        'countIn': boolean(c.get('countIn'), 'count-in'),
    }


def monitor(value: object) -> dict[str, Any]:
    m = obj(value, 'monitor')
    return {
        'enabled': boolean(m.get('enabled'), 'monitor on/off'),
        'volume': number(m.get('volume'), 'monitor volume', 0, 1),
    }


def clip(value: object) -> dict[str, Any]:
    c = obj(value, 'clip')
    length = c.get('length')
    out = {
        'start': number(c.get('start'), 'clip start', 0, MAX_SECONDS),
        'offset': number(c.get('offset'), 'clip offset', 0, MAX_SECONDS),
        # None means "until the end of the take", so a clip can be made before the take's length is known.
        'length': None if length is None else number(length, 'clip length', 0.001, MAX_SECONDS),
    }
    # A piece can come from another take of the same track (a recording added to it later).
    if c.get('take') is not None:
        out['take'] = check_id(c['take'], 'take id')
    # Each piece has an id it keeps when moved or trimmed; one without gets a new one.
    out['id'] = c['id'] if isinstance(c.get('id'), str) and ID_RE.fullmatch(c['id']) else new_id()
    return out


def with_ids(take_id: str, clips: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pieces saved before pieces had ids get one made from where they are, so it's the same each time
    the project is read, until the next save stores it."""
    out = []
    for i, c in enumerate(clips):
        if 'id' not in c:
            key = f'{take_id}:{i}:{c["start"]}:{c["offset"]}:{c.get("take")}'
            c = {**c, 'id': hashlib.sha1(key.encode()).hexdigest()[:12]}
        out.append(c)
    return out


def clip_source(c: dict[str, Any], take_id: str) -> str:
    return c.get('take') or take_id


MIN_PIECE = 0.05


def link_or_copy(src: str | Path, dst: str | Path) -> None:
    """A hard link to `src` (no extra space), or a copy where links aren't possible."""
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def copy_take_files(source: Path, to: Path) -> None:
    """A take's files in a new folder, as hard links; not its take.json or any half-written file."""
    to.mkdir(parents=True)
    for f in source.iterdir():
        if f.is_file() and f.name != 'take.json' and not f.name.startswith('.'):
            link_or_copy(f, to / f.name)


def active_take(track: dict[str, Any]) -> dict[str, Any] | None:
    return next((k for k in track['takes'] if k['id'] == track['activeTakeId']), None)


def clip_ends(project: Project, take_id: str) -> Callable[[dict[str, Any]], float]:
    """Where each piece of a take ends (infinity while its recording's length isn't known), reading each
    recording's length once."""
    lengths: dict[str, float | None] = {}

    def end_of(c: dict[str, Any]) -> float:
        source = clip_source(c, take_id)
        if source not in lengths:
            lengths[source] = project.take(source).get('duration')
        end = clip_end(c, lengths[source])
        return math.inf if end is None else end

    return end_of


def cut_out(
    clips: list[dict[str, Any]], end_of: Callable[[dict[str, Any]], float], start: float, stop: float
) -> list[dict[str, Any]]:
    """The pieces with the stretch from `start` to `stop` removed; `end_of(clip)` is where a piece ends."""
    out = []
    for c in clips:
        end = end_of(c)
        if end <= start or c['start'] >= stop:
            out.append(c)
            continue
        if c['start'] < start and min(end, start) - c['start'] > MIN_PIECE:
            out.append({**c, 'length': round(min(end, start) - c['start'], 6)})
        if end > stop:
            s = max(c['start'], stop)
            if end - s > MIN_PIECE:
                length = None if c['length'] is None else round(end - s, 6)
                out.append(
                    {
                        **c,
                        # The left part keeps the piece's id; this part is a new piece.
                        'id': new_id(),
                        'start': round(s, 6),
                        'offset': round(c['offset'] + s - c['start'], 6),
                        'length': length,
                    }
                )
    return sorted(out, key=lambda c: c['start'])


def clip_end(c: dict[str, Any], duration: float | None) -> float | None:
    if c['length'] is not None:
        return c['start'] + c['length']
    if duration is None:
        return None
    return c['start'] + max(0.0, duration - c['offset'])


class Project:
    def __init__(self, store: Store, project_id: str) -> None:
        self.store = store
        self.id = project_id
        self.dir = store.projects_dir / project_id
        self.file = self.dir / 'project.json'
        self.takes_dir = self.dir / 'takes'
        self.imports_dir = self.dir / 'imports'
        self.exports_dir = self.dir / 'exports'

    def read(self) -> dict[str, Any]:
        return read_json(self.file)

    def write(self, data: dict[str, Any]) -> None:
        write_json(self.file, data)

    def take_dir(self, take_id: str) -> Path:
        return self.takes_dir / check_id(take_id, 'take id')

    def take(self, take_id: str) -> dict[str, Any]:
        return read_json(self.take_dir(take_id) / 'take.json')

    def has_take(self, take_id: str) -> bool:
        return (self.take_dir(take_id) / 'take.json').is_file()

    def write_take(self, info: dict[str, Any]) -> None:
        write_json(self.take_dir(info['id']) / 'take.json', info)

    def take_ids(self) -> list[str]:
        if not self.takes_dir.is_dir():
            return []
        return sorted(p.name for p in self.takes_dir.iterdir() if ID_RE.fullmatch(p.name) and p.is_dir())

    def payload(self) -> dict[str, Any]:
        """The project as sent to the page: project.json plus each take's server-side details."""
        data = self.read()
        data.setdefault('preRollBars', DEFAULT_PRE_ROLL)
        data.setdefault('monitor', dict(DEFAULT_MONITOR))
        data.setdefault('askBeforeDelete', True)
        for track in data['tracks']:
            for take in track['takes']:
                try:
                    info = self.take(take['id'])
                except NotFound:
                    info = {'status': 'error', 'error': 'take files are missing'}
                take['info'] = {k: v for k, v in info.items() if k != 'id'}
                take['clips'] = with_ids(take['id'], take['clips'])
        return data

    def pieces(self, track: dict[str, Any]) -> Iterator[tuple[dict[str, Any], str, dict[str, Any]]]:
        """The pieces of a track's take, each with the take its recording is in and that take's details;
        pieces whose recording has gone are left out."""
        take = active_take(track)
        for clip in take['clips'] if take else []:
            source = clip_source(clip, take['id'])
            try:
                yield clip, source, self.take(source)
            except NotFound:
                continue

    def summary(self) -> dict[str, Any]:
        data = self.read()
        length = 0.0
        for track in data['tracks']:
            for clip, _, info in self.pieces(track):
                length = max(length, clip_end(clip, info.get('duration')) or 0.0)
        return {
            'id': self.id,
            'name': data['name'],
            'length': length,
            'updated': data['updated'],
            'tracks': len(data['tracks']),
            'tempo': data['tempo'],
            'timeSignature': data['timeSignature'],
        }


class Store:
    """Projects on disk, one folder each. Changes go through one lock so requests can't interleave."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.projects_dir = root / 'projects'
        self.settings_file = root / 'settings.json'
        self.projects_dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()

    def project(self, project_id: str) -> Project:
        project = Project(self, check_id(project_id, 'project id'))
        if not project.file.is_file():
            raise NotFound(project_id)
        return project

    def projects(self) -> list[Project]:
        out = []
        for p in self.projects_dir.iterdir():
            if ID_RE.fullmatch(p.name) and (p / 'project.json').is_file():
                out.append(Project(self, p.name))
        return out

    def create(self, body: dict[str, Any]) -> Project:
        name = text(body.get('name', 'Untitled'), 'name')
        tempo = number(body.get('tempo', 100), 'tempo', 20, 300)
        sig = time_signature(body.get('timeSignature', [4, 4]))
        with self.lock:
            project = Project(self, new_id())
            project.dir.mkdir()
            for d in (project.takes_dir, project.imports_dir, project.exports_dir):
                d.mkdir()
            stamp = now()
            project.write(
                {
                    'format': FORMAT,
                    'id': project.id,
                    'name': name,
                    'created': stamp,
                    'updated': stamp,
                    'revision': 1,
                    'tempo': tempo,
                    'timeSignature': sig,
                    'latencyAdjustMs': 0.0,
                    'preRollBars': DEFAULT_PRE_ROLL,
                    'click': dict(DEFAULT_CLICK),
                    'monitor': dict(DEFAULT_MONITOR),
                    'askBeforeDelete': True,
                    'tracks': [],
                }
            )
        return project

    def duplicate(self, project_id: str) -> Project:
        """A copy of a project with all its takes, named "… copy". The files are hard links, so it takes no
        space; exports aren't copied."""
        with self.lock:
            source = self.project(project_id)
            data = source.read()
            copy = Project(self, new_id())
            copy.dir.mkdir()
            copy.exports_dir.mkdir()
            copy.takes_dir.mkdir()
            for take_id in source.take_ids():
                try:
                    info = source.take(take_id)
                except NotFound:
                    continue
                # One still being recorded isn't on the timeline yet, and would go on growing in place.
                if info.get('status') == 'recording':
                    continue
                copy_take_files(source.take_dir(take_id), copy.take_dir(take_id))
                info.pop('unusedSince', None)
                copy.write_take(info)
            if source.imports_dir.is_dir():
                shutil.copytree(source.imports_dir, copy.imports_dir, copy_function=link_or_copy)
            else:
                copy.imports_dir.mkdir()
            stamp = now()
            name = text(f'{data["name"][:55]} copy', 'name')
            copy.write(
                {**data, 'id': copy.id, 'name': name, 'created': stamp, 'updated': stamp, 'revision': 1}
            )
            return copy

    def discard_if_empty(self, project_id: str, later: bool = False) -> bool:
        """Delete a project with nothing on its tracks, which isn't worth keeping. With `later`
        (the tab was closed, or is reloading), it's only marked, and goes when the projects are next
        listed unless it's opened again first. Returns whether it was empty."""
        with self.lock:
            project = self.project(project_id)
            data = project.read()
            if any(t['takes'] for t in data['tracks']) or self._recording(project):
                return False
            if later:
                (project.dir / DISCARD_MARK).touch()
            else:
                shutil.rmtree(project.dir)
            return True

    @staticmethod
    def _recording(project: Project) -> bool:
        """Whether a recording is being made, which isn't on a track until it's finished. Takes kept only
        so that undo still works (D48) don't count."""
        for take_id in project.take_ids():
            try:
                if project.take(take_id).get('status') == 'recording':
                    return True
            except NotFound:
                continue
        return False

    def keep(self, project_id: str) -> None:
        """Opened again: no longer to be discarded."""
        (self.project(project_id).dir / DISCARD_MARK).unlink(missing_ok=True)

    def discard_marked(self) -> None:
        for project in self.projects():
            if (project.dir / DISCARD_MARK).is_file() and not self.discard_if_empty(project.id):
                self.keep(project.id)

    def delete(self, project_id: str) -> None:
        with self.lock:
            shutil.rmtree(self.project(project_id).dir)

    def update(self, project_id: str, body: dict[str, Any]) -> dict[str, Any]:
        """Replace the editable parts of a project. Fails with Conflict if the page's copy is out of date."""
        body = obj(body, 'project')
        with self.lock:
            project = self.project(project_id)
            data = project.read()
            if body.get('revision') != data['revision']:
                raise Conflict(project.payload())
            data.update(
                name=text(body.get('name'), 'name'),
                tempo=number(body.get('tempo'), 'tempo', 20, 300),
                timeSignature=time_signature(body.get('timeSignature')),
                latencyAdjustMs=number(body.get('latencyAdjustMs'), 'latency fine-tune', -200, 200),
                # Projects from before pre-roll existed get the default.
                preRollBars=integer(body.get('preRollBars', DEFAULT_PRE_ROLL), 'pre-roll', 0, 4),
                click=click(body.get('click')),
                monitor=monitor(body.get('monitor', DEFAULT_MONITOR)),
                askBeforeDelete=boolean(body.get('askBeforeDelete', True), 'ask before deleting'),
                tracks=self._tracks(project, body.get('tracks')),
            )
            data['revision'] += 1
            data['updated'] = now()
            project.write(data)
            return project.payload()

    def _tracks(self, project: Project, value: object) -> list[dict[str, Any]]:
        tracks = []
        seen_tracks: set[str] = set()
        seen_takes: set[str] = set()
        slots: set[int] = set()
        # Each take's length, read once per save rather than once per piece.
        durations: dict[str, float | None] = {}
        for t in lst(value, 'tracks', MAX_TRACKS):
            t = obj(t, 'track')
            track_id = check_id(t.get('id'), 'track id')
            slot = integer(t.get('gridSlot'), 'grid position', 0, MAX_TRACKS - 1)
            if track_id in seen_tracks:
                raise InvalidInput('duplicate track id')
            if slot in slots:
                raise InvalidInput('two tracks have the same grid position')
            seen_tracks.add(track_id)
            slots.add(slot)
            takes = []
            for k in lst(t.get('takes', []), 'takes', MAX_TAKES):
                k = obj(k, 'take')
                take_id = check_id(k.get('id'), 'take id')
                if take_id in seen_takes:
                    raise InvalidInput('a take is used twice')
                try:
                    durations[take_id] = project.take(take_id).get('duration')
                except NotFound:
                    raise InvalidInput('unknown take') from None
                seen_takes.add(take_id)
                clips = [clip(c) for c in lst(k.get('clips'), 'clips', MAX_CLIPS)]
                if not clips:
                    raise InvalidInput('a take needs at least one clip')
                ids: set[str] = set()
                for c in clips:
                    if c.get('take') == take_id:
                        del c['take']
                    if c['id'] in ids:
                        c['id'] = new_id()
                    ids.add(c['id'])
                takes.append({'id': take_id, 'clips': clips})
            own = {k['id'] for k in takes}
            for k in takes:
                for c in k['clips']:
                    source = clip_source(c, k['id'])
                    if source not in own:
                        raise InvalidInput('a piece comes from a take that is not in the track')
                    duration = durations[source]
                    if duration is not None and c['offset'] >= duration:
                        raise InvalidInput('clip starts after the end of the take')
            active = t.get('activeTakeId')
            if active is not None and active not in {k['id'] for k in takes}:
                raise InvalidInput('active take is not in the track')
            tracks.append(
                {
                    'id': track_id,
                    'name': text(t.get('name'), 'track name', 60),
                    'muted': boolean(t.get('muted'), 'mute'),
                    'solo': boolean(t.get('solo'), 'solo'),
                    'volume': number(t.get('volume'), 'volume', 0, 2),
                    'gridSlot': slot,
                    'activeTakeId': active,
                    'takes': takes,
                }
            )
        return tracks

    def add_take(
        self,
        project_id: str,
        track_id: str,
        info: dict[str, Any],
        first_clip: dict[str, Any],
        until: float | None = None,
    ) -> str:
        """Create a take and put it on the track (see place_take). Returns the take id."""
        with self.lock:
            project = self.project(project_id)
            if not any(t['id'] == track_id for t in project.read()['tracks']):
                raise InvalidInput('unknown track')
            take_id = self.create_take(project_id, {**info, 'placement': first_clip})
            self.place_take(project_id, track_id, take_id, first_clip, until)
            return take_id

    def create_take(self, project_id: str, info: dict[str, Any]) -> str:
        """Make a take's folder and take.json, without putting it in the project yet."""
        with self.lock:
            project = self.project(project_id)
            take_id = new_id()
            project.take_dir(take_id).mkdir(parents=True)
            project.write_take({'id': take_id, 'created': now(), **info})
            return take_id

    def place_take(
        self,
        project_id: str,
        track_id: str,
        take_id: str,
        first_clip: dict[str, Any],
        until: float | None = None,
        loop: dict[str, float] | None = None,
    ) -> None:
        """Put a take on a track.

        With `until` (where the recording ends on the timeline) and a take already on the track, the
        recording is added to that take as a piece, replacing whatever it covers. Otherwise it becomes
        the track's take. With a `loop` and at least one whole time round it, each time round becomes a
        version of the track instead (see _loop_versions).
        """
        with self.lock:
            project = self.project(project_id)
            data = project.read()
            track = next((t for t in data['tracks'] if t['id'] == track_id), None)
            if track is None:
                raise InvalidInput('unknown track')
            if any(k['id'] == take_id for k in track['takes']):
                return
            track['takes'].append({'id': take_id, 'clips': [{**first_clip, 'id': new_id()}]})
            base = active_take(track)
            passes = 0
            if loop is not None and until is not None:
                passes = math.floor((until - loop['start'] + PASS_SLACK) / (loop['end'] - loop['start']))
            if passes > 0:
                self._loop_versions(project, track, take_id, base, first_clip, loop, passes)
            elif base is not None and until is not None and until > first_clip['start']:
                length = round(until - first_clip['start'], 6)
                piece = {**first_clip, 'length': length, 'take': take_id, 'id': new_id()}
                clips = with_ids(base['id'], base['clips'])
                kept = cut_out(clips, clip_ends(project, base['id']), first_clip['start'], until)
                base['clips'] = sorted([*kept, piece], key=lambda c: c['start'])
            else:
                track['activeTakeId'] = take_id
            data['revision'] += 1
            data['updated'] = now()
            project.write(data)

    def _loop_versions(
        self,
        project: Project,
        track: dict[str, Any],
        take_id: str,
        base: dict[str, Any] | None,
        first_clip: dict[str, Any],
        loop: dict[str, float],
        passes: int,
    ) -> None:
        """Make a version of the track for each time round the loop (the last MAX_PASSES of them): its
        take, with the loop's stretch taken from that time round. The last one is used. A version is a
        take with no recording of its own; the take it copies becomes a hidden source, with a copy of it
        as the version it was."""
        start, end = loop['start'], loop['end']
        length = round(end - start, 6)
        outside: list[dict[str, Any]] = []
        if base is not None:
            clips = [{**c, 'take': clip_source(c, base['id'])} for c in with_ids(base['id'], base['clips'])]
            outside = cut_out(clips, clip_ends(project, base['id']), start, end)
            if any(not c.get('take') for c in base['clips']):
                at = track['takes'].index(base) + 1
                copy = {'id': self._new_version(project), 'clips': [{**c, 'id': new_id()} for c in clips]}
                track['takes'].insert(at, copy)
        for i in range(max(0, passes - MAX_PASSES), passes):
            piece = {
                **first_clip,
                'offset': round(first_clip['offset'] + i * length, 6),
                'length': length,
                'take': take_id,
                'id': new_id(),
            }
            kept = [{**c, 'id': new_id()} for c in outside]
            version = self._new_version(project)
            track['takes'].append({'id': version, 'clips': sorted([*kept, piece], key=lambda c: c['start'])})
            track['activeTakeId'] = version

    def _new_version(self, project: Project) -> str:
        return self.create_take(project.id, {'kind': 'version', 'status': 'ready', 'duration': None})

    def copy_take(self, project_id: str, take_id: str) -> str:
        """A new take with the same recording, for putting pieces of it on another track. The files are
        hard links, so the copy takes no space and doesn't depend on the original. It isn't in the
        project until the page saves a track that uses it. Returns its id."""
        with self.lock:
            project = self.project(project_id)
            info = project.take(take_id)
            if info.get('kind') not in ('recording', 'import') or info.get('status') != 'ready':
                raise InvalidInput('only a recording that has finished converting can be copied')
            copy_id = new_id()
            copy_take_files(project.take_dir(take_id), project.take_dir(copy_id))
            info.pop('unusedSince', None)
            project.write_take({**info, 'id': copy_id, 'created': now(), 'copiedFrom': take_id})
            return copy_id

    def update_take(self, project_id: str, take_id: str, **changes: Any) -> dict[str, Any]:
        with self.lock:
            project = self.project(project_id)
            info = project.take(take_id)
            info.update(changes)
            project.write_take(info)
            return info

    def clean_up(self, project_id: str) -> list[str]:
        """Delete files of takes the project hasn't used for KEEP_UNUSED; the first time a take is found
        unused it's only marked. Returns the removed take ids."""
        with self.lock:
            project = self.project(project_id)
            data = project.read()
            used = {k['id'] for t in data['tracks'] for k in t['takes']}
            removed = []
            for take_id in project.take_ids():
                try:
                    info = project.take(take_id)
                except NotFound:
                    info = None
                if take_id in used:
                    # Used again (an undo after a reload brought it back).
                    if info and info.pop('unusedSince', None):
                        project.write_take(info)
                    continue
                if info is not None:
                    if info.get('status') in ('recording', 'processing') and not _stale(info):
                        continue
                    # Kept for a while, so undo still works after the page is reloaded.
                    since = info.get('unusedSince')
                    if since is None:
                        project.write_take({**info, 'unusedSince': now()})
                        continue
                    if datetime.now(UTC) - datetime.fromisoformat(since) < KEEP_UNUSED:
                        continue
                shutil.rmtree(project.take_dir(take_id))
                removed.append(take_id)
            if project.imports_dir.is_dir():
                for f in project.imports_dir.iterdir():
                    owner = f.name.split('.', 1)[0]
                    if not (ID_RE.fullmatch(owner) and project.take_dir(owner).is_dir()):
                        f.unlink()
            return removed

    def settings(self) -> dict[str, Any]:
        try:
            settings = read_json(self.settings_file)
        except NotFound:
            settings = {}
        settings.pop('latency', None)
        calibration = settings.get('calibration')
        # Calibrations used to be kept per browser; only Chrome records now (D22).
        if isinstance(calibration, dict) and 'seconds' not in calibration:
            calibration = calibration.get('chrome')
        settings['calibration'] = calibration or None
        # One per pair of input and output devices, by the page's name for the pair.
        if not isinstance(settings.get('calibrations'), dict):
            settings['calibrations'] = {}
        return settings

    def save_settings(self, settings: dict[str, Any]) -> None:
        with self.lock:
            write_json(self.settings_file, settings)


def _stale(info: dict[str, Any]) -> bool:
    try:
        created = datetime.fromisoformat(info['created'])
    except (KeyError, TypeError, ValueError):
        return True
    return datetime.now(UTC) - created > STALE_AFTER
