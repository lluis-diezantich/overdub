from __future__ import annotations

import logging
import queue
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from .store import new_id

log = logging.getLogger(__name__)

State = Literal['queued', 'working', 'done', 'error', 'cancelled']


@dataclass
class Job:
    id: str
    kind: str
    project_id: str
    target: str
    params: dict[str, Any] = field(default_factory=dict)
    state: State = 'queued'
    progress: float = 0.0
    error: str | None = None
    result: Any = None
    started: float | None = None
    finished: float | None = None
    # Asked to stop; the runner checks it between steps and raises JobCancelled.
    cancelled: bool = False

    def report(self, progress: float) -> None:
        self.progress = min(1.0, max(self.progress, progress))

    def public(self) -> dict[str, Any]:
        return {
            'id': self.id,
            'kind': self.kind,
            'target': self.target,
            'state': self.state,
            'progress': round(self.progress, 3),
            'error': self.error,
            'result': self.result,
        }


class JobFailed(Exception):
    """A failure with a message meant for the user."""


class JobCancelled(Exception):
    """The job was stopped on request."""


def check_cancelled(job: Job) -> None:
    if job.cancelled:
        raise JobCancelled


Runner = Callable[[Job], Any]


class Jobs:
    """Runs background work (conversions, exports) one job at a time in a worker thread."""

    def __init__(self, runners: dict[str, Runner]) -> None:
        self.runners = runners
        self._queue: queue.Queue[Job] = queue.Queue()
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()

    def submit(self, kind: str, project_id: str, target: str, **params: Any) -> Job:
        if kind not in self.runners:
            raise ValueError(f'unknown job kind {kind}')
        with self._lock:
            for job in self._jobs.values():
                same = (job.kind, job.project_id, job.target) == (kind, project_id, target)
                if same and job.state in ('queued', 'working') and not job.cancelled:
                    return job
            job = Job(new_id(), kind, project_id, target, params)
            self._jobs[job.id] = job
        self._queue.put(job)
        return job

    def get(self, job_id: str) -> Job | None:
        return self._jobs.get(job_id)

    def cancel(self, job: Job) -> bool:
        """Stop a job: at once if it hasn't started, otherwise at its next check. Returns whether it was
        dropped before starting, so its runner won't clean up after it."""
        job.cancelled = True
        if job.state == 'queued':
            job.state = 'cancelled'
            return True
        return False

    def start(self) -> threading.Thread:
        thread = threading.Thread(target=self._loop, name='jobs', daemon=True)
        thread.start()
        return thread

    def run_next(self, timeout: float | None = None) -> Job | None:
        try:
            job = self._queue.get(timeout=timeout)
        except queue.Empty:
            return None
        if job.cancelled:
            return job
        job.state = 'working'
        job.started = time.time()
        log.info('▶ %s %s', job.kind, job.target)
        try:
            job.result = self.runners[job.kind](job)
            job.progress = 1.0
            job.state = 'done'
            log.info('✔ %s %s (%.1f s)', job.kind, job.target, time.time() - job.started)
        except JobCancelled:
            job.state = 'cancelled'
            log.info('■ %s %s cancelled', job.kind, job.target)
        except JobFailed as e:
            job.state = 'error'
            job.error = str(e)
            log.warning('✘ %s %s: %s', job.kind, job.target, e)
        except Exception:
            job.state = 'error'
            job.error = 'something went wrong, see the server log'
            log.exception('✘ %s %s failed', job.kind, job.target)
        finally:
            job.finished = time.time()
        return job

    def _loop(self) -> None:
        while True:
            self.run_next()
