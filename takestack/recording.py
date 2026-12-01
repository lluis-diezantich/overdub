"""Recordings stream to disk while they're being made, so a crash or a closed tab loses at most a second.

A recording starts as a take with status "recording" that isn't on the timeline yet. The page appends
the captured audio (raw 32-bit float samples) and the camera file as they come; when it stops, or when
nothing has arrived for a while, the take is finished: placed on its track and converted.
"""

from __future__ import annotations

import logging
import time
from pathlib import Path
from typing import Any

from .jobs import Jobs
from .store import InvalidInput, NotFound, Project, Store, now

log = logging.getLogger(__name__)

CAPTURE = 'capture.f32'
RECORDING_TYPES = {'video/webm': 'webm', 'video/mp4': 'mp4', 'audio/webm': 'webm', 'audio/mp4': 'mp4'}
# A recording that has had nothing new for this long was abandoned (a crash, a closed tab).
IDLE_SECONDS = 60
MIN_SECONDS = 0.1


class AppendRejected(Exception):
    """The upload doesn't continue the file where it ends; `size` is where it does."""

    def __init__(self, size: int) -> None:
        super().__init__(f'the file is {size} bytes long')
        self.size = size


def part_path(project: Project, take_id: str, part: str, info: dict[str, Any]) -> Path:
    folder = project.take_dir(take_id)
    if part == 'capture':
        return folder / CAPTURE
    return folder / f'original.{RECORDING_TYPES.get(info.get("mimeType", ""), "webm")}'


def append(store: Store, project: Project, take_id: str, part: str, at: int, data: bytes, limit: int) -> int:
    """Add `data` at byte `at` of a part. Sending the same piece again is harmless. Returns the new size."""
    with store.lock:
        info = project.take(take_id)
        if info.get('status') != 'recording':
            raise InvalidInput('this take is not being recorded')
        path = part_path(project, take_id, part, info)
        size = path.stat().st_size if path.exists() else 0
        if at + len(data) <= size:
            return size
        if at != size:
            raise AppendRejected(size)
        if size + len(data) > limit:
            raise InvalidInput('the recording is too long')
        with path.open('ab') as f:
            f.write(data)
        return size + len(data)


def finish(store: Store, jobs: Jobs, project_id: str, take_id: str) -> bool:
    """Place a recording on its track and start converting it. Returns False if it was already finished.

    A recording too short to use is deleted; one whose track has gone is kept off the timeline (and
    cleaned up later).
    """
    with store.lock:
        project = store.project(project_id)
        info = project.take(take_id)
        if info.get('status') != 'recording':
            return False
        capture = project.take_dir(take_id) / CAPTURE
        samples = capture.stat().st_size // 4 if capture.exists() else 0
        duration = samples / info['sampleRate']
        if duration < MIN_SECONDS:
            store.update_take(project_id, take_id, status='error', error='the recording is empty')
            return True
        until = info['recordStart'] + duration - info['latency']
        if until - info['placement']['start'] < MIN_SECONDS:
            # Stopped during the count-in or pre-roll: nothing was recorded where the take would go.
            store.update_take(project_id, take_id, status='error', error='stopped before recording began')
            return True
        try:
            store.place_take(project_id, info['track'], take_id, info['placement'], until, info.get('loop'))
        except InvalidInput:
            store.update_take(project_id, take_id, status='error', error='its track was deleted')
            return True
        store.update_take(project_id, take_id, status='processing', finished=now())
    jobs.submit('convert', project_id, take_id)
    return True


def last_change(project: Project, take_id: str) -> float:
    folder = project.take_dir(take_id)
    return max((p.stat().st_mtime for p in folder.iterdir()), default=0.0)


def recover(
    store: Store, jobs: Jobs, project: Project | None = None, idle: float = IDLE_SECONDS
) -> list[str]:
    """Finish recordings nothing has arrived for in `idle` seconds. Returns their take ids."""
    finished = []
    for p in [project] if project else store.projects():
        for take_id in p.take_ids():
            try:
                if p.take(take_id).get('status') != 'recording':
                    continue
            except NotFound:
                continue
            if time.time() - last_change(p, take_id) < idle:
                continue
            log.warning('finishing recording %s, which stopped without being finished', take_id)
            if finish(store, jobs, p.id, take_id):
                finished.append(take_id)
    return finished


def resume_conversions(store: Store, jobs: Jobs, project: Project | None = None) -> None:
    """Start conversions again that were interrupted (a restart) or copied unfinished (a duplicate)."""
    for p in [project] if project else store.projects():
        for take_id in p.take_ids():
            try:
                if p.take(take_id).get('status') == 'processing':
                    jobs.submit('convert', p.id, take_id)
            except NotFound:
                continue
