from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from takestack.jobs import Job, Jobs
from takestack.server import App
from takestack.store import Store, new_id


class Client:
    def __init__(self, base: str) -> None:
        self.base = base

    def request(
        self, method: str, path: str, body: bytes | None = None, headers: dict[str, str] | None = None
    ) -> tuple[int, bytes, dict[str, str]]:
        req = Request(self.base + path, data=body, method=method, headers=headers or {})
        try:
            with urlopen(req) as res:
                return res.status, res.read(), dict(res.headers)
        except HTTPError as e:
            return e.code, e.read(), dict(e.headers)

    def json(self, method: str, path: str, body: object = None) -> tuple[int, Any]:
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        code, raw, _ = self.request(method, path, data, {'Content-Type': 'application/json'})
        return code, json.loads(raw) if raw else None


@pytest.fixture
def store(tmp_path: Path) -> Store:
    return Store(tmp_path / 'data')


@pytest.fixture
def ran() -> list[Job]:
    return []


@pytest.fixture
def jobs(ran: list[Job]) -> Jobs:
    return Jobs({'convert': ran.append, 'export': ran.append})


@pytest.fixture
def client(store: Store, jobs: Jobs, tmp_path: Path) -> Iterator[Client]:
    web = tmp_path / 'web'
    (web / 'js').mkdir(parents=True)
    (web / 'index.html').write_text('<!doctype html><title>t</title>')
    (web / 'js' / 'main.js').write_text('export {}')
    app = App(('127.0.0.1', 0), store, jobs, web_dir=web, status=lambda: {'ffmpeg': True})
    thread = threading.Thread(target=app.serve_forever, args=(0.02,), daemon=True)
    thread.start()
    yield Client(f'http://127.0.0.1:{app.server_address[1]}')
    app.shutdown()
    app.server_close()


def editable(project: dict[str, Any]) -> dict[str, Any]:
    """The part of a project the page sends back when saving."""
    keys = (
        'revision',
        'name',
        'tempo',
        'timeSignature',
        'latencyAdjustMs',
        'preRollBars',
        'click',
        'monitor',
        'askBeforeDelete',
        'tracks',
    )
    out = {k: json.loads(json.dumps(project[k])) for k in keys}
    for track in out['tracks']:
        for take in track['takes']:
            take.pop('info', None)
    return out


def track(slot: int = 0, **fields: Any) -> dict[str, Any]:
    return {
        'id': new_id(),
        'name': f'Track {slot + 1}',
        'muted': False,
        'solo': False,
        'volume': 1.0,
        'gridSlot': slot,
        'activeTakeId': None,
        'takes': [],
        **fields,
    }


def with_track(client: Client, project: dict[str, Any], **fields: Any) -> tuple[dict[str, Any], str]:
    body = editable(project)
    t = track(len(body['tracks']), **fields)
    body['tracks'].append(t)
    code, project = client.json('PUT', f'/api/projects/{project["id"]}', body)
    assert code == 200, project
    return project, t['id']


def plain(clips: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pieces without their ids, to compare positions."""
    return [{k: v for k, v in c.items() if k != 'id'} for c in clips]
