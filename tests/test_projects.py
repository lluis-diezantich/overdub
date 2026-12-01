from __future__ import annotations

import http.client
from typing import Any

import pytest

from takestack.store import Store

from .conftest import Client, editable, track, with_track


def create(client: Client, **body: Any) -> dict[str, Any]:
    code, project = client.json('POST', '/api/projects', body)
    assert code == 201, project
    return project


def test_serves_page_and_modules(client: Client) -> None:
    code, _, headers = client.request('GET', '/')
    assert code == 200
    assert headers['Content-Type'].startswith('text/html')
    code, _, headers = client.request('GET', '/js/main.js')
    assert code == 200
    assert 'javascript' in headers['Content-Type']


@pytest.mark.parametrize('path', ['/../pyproject.toml', '/js/../../secret', '/%2e%2e/x', '/nope.js'])
def test_static_files_cannot_escape_web_dir(client: Client, path: str) -> None:
    code, _, _ = client.request('GET', path)
    assert code == 404


def test_connection_is_kept_alive_and_closed_after_errors(client: Client) -> None:
    host, port = client.base.removeprefix('http://').split(':')
    conn = http.client.HTTPConnection(host, int(port))
    for _ in range(3):
        conn.request('GET', '/api/projects')
        res = conn.getresponse()
        res.read()
        assert res.status == 200
        assert res.getheader('Connection') != 'close'
    conn.request('GET', '/api/projects/nothere')
    res = conn.getresponse()
    res.read()
    assert res.status == 400
    assert res.getheader('Connection') == 'close'


def test_create_list_open_rename_delete(client: Client, store: Store) -> None:
    project = create(client, name='  First   song ', tempo=92)
    assert project['name'] == 'First song'
    assert project['tempo'] == 92
    assert project['timeSignature'] == [4, 4]
    assert project['click'] == {'enabled': True, 'volume': 0.7, 'countIn': False}
    assert project['preRollBars'] == 1
    assert project['monitor'] == {'enabled': False, 'volume': 0.8}
    assert project['askBeforeDelete'] is True

    code, projects = client.json('GET', '/api/projects')
    assert code == 200
    assert projects == [
        {
            'id': project['id'],
            'name': 'First song',
            'length': 0.0,
            'updated': project['updated'],
            'tracks': 0,
            'tempo': 92,
            'timeSignature': [4, 4],
        }
    ]

    body = editable(project) | {'name': 'Renamed', 'timeSignature': [3, 4]}
    code, saved = client.json('PUT', f'/api/projects/{project["id"]}', body)
    assert code == 200
    assert saved['name'] == 'Renamed'
    assert saved['revision'] == project['revision'] + 1

    # Survives a server restart: a fresh Store reads the same files.
    assert Store(store.root).project(project['id']).read()['timeSignature'] == [3, 4]

    code, _ = client.json('DELETE', f'/api/projects/{project["id"]}')
    assert code == 200
    code, _ = client.json('GET', f'/api/projects/{project["id"]}')
    assert code == 404


def test_saving_writes_atomically(client: Client, store: Store) -> None:
    project = create(client)
    with_track(client, project)
    files = {p.name for p in (store.projects_dir / project['id']).iterdir()}
    assert files == {'project.json', 'takes', 'imports', 'exports'}


def test_stale_revision_is_rejected_with_the_current_project(client: Client) -> None:
    project = create(client)
    project2, _ = with_track(client, project)
    code, body = client.json('PUT', f'/api/projects/{project["id"]}', editable(project))
    assert code == 409
    assert body['project']['revision'] == project2['revision']


@pytest.mark.parametrize(
    ('change', 'message'),
    [
        ({'name': ''}, 'name'),
        ({'tempo': 5}, 'tempo'),
        ({'tempo': '100'}, 'tempo'),
        ({'tempo': True}, 'tempo'),
        ({'timeSignature': [4, 3]}, 'beat unit'),
        ({'latencyAdjustMs': 500}, 'fine-tune'),
        ({'preRollBars': 9}, 'pre-roll'),
        ({'click': {'enabled': 1, 'volume': 0.5, 'countIn': True}}, 'click'),
        ({'monitor': {'enabled': True, 'volume': 2}}, 'monitor volume'),
        ({'tracks': [track(i) for i in range(9)]}, 'too many'),
        ({'tracks': [track(0), track(0)]}, 'grid position'),
        ({'tracks': [track(0, id='../../etc')]}, 'track id'),
        ({'tracks': [track(0, volume=3)]}, 'volume'),
        ({'tracks': [track(0, activeTakeId='aaaaaaaaaaaa')]}, 'active take'),
        ({'tracks': [track(0, takes=[{'id': 'aaaaaaaaaaaa', 'clips': []}])]}, 'unknown take'),
    ],
)
def test_invalid_projects_are_rejected(client: Client, change: dict[str, Any], message: str) -> None:
    project = create(client)
    code, body = client.json('PUT', f'/api/projects/{project["id"]}', editable(project) | change)
    assert code == 400
    assert message in body['error']


@pytest.mark.parametrize('body', [b'not json', b'[]'])
def test_bad_bodies_are_rejected(client: Client, body: bytes) -> None:
    code, _ = client.json('POST', '/api/projects', body)
    assert code == 400


def test_unknown_routes_are_404(client: Client) -> None:
    assert client.json('GET', '/api/nothing')[0] == 404
    assert client.json('DELETE', '/api/projects')[0] == 404


def test_calibration_is_saved(client: Client, store: Store) -> None:
    assert client.json('GET', '/api/settings') == (200, {'calibration': None, 'calibrations': {}})
    calibration = {
        'seconds': 0.0726,
        'spreadMs': 0.01,
        'clicks': 16,
        'browser': 'Chrome 142',
        'measured': 'today',
    }
    code, settings = client.json('PUT', '/api/calibration', calibration)
    assert code == 200
    assert settings['calibration'] == calibration
    assert client.json('PUT', '/api/calibration', calibration | {'seconds': 3})[0] == 400


def test_calibration_kept_per_browser_is_carried_over(store: Store) -> None:
    chrome = {'seconds': 0.07, 'spreadMs': 0.1, 'clicks': 16, 'browser': 'Chrome', 'measured': 'x'}
    store.save_settings({'calibration': {'chrome': chrome, 'firefox': chrome | {'seconds': 0.08}}})
    assert store.settings()['calibration'] == chrome
    store.save_settings({'calibration': {'firefox': chrome}})
    assert store.settings()['calibration'] is None


def test_status_reports_ffmpeg(client: Client) -> None:
    assert client.json('GET', '/api/status') == (200, {'ffmpeg': True})


def test_head_requests_get_no_body(client: Client) -> None:
    code, body, headers = client.request('HEAD', '/api/projects')
    assert code == 200
    assert body == b''
    assert int(headers['Content-Length']) > 0


def test_duplicate_a_project(client: Client, store: Store) -> None:
    project = create(client, name='Song')
    project, track_id = with_track(client, project)
    code, summary = client.json('POST', f'/api/projects/{project["id"]}/duplicate')
    assert code == 201
    assert summary['name'] == 'Song copy' and summary['tracks'] == 1 and summary['id'] != project['id']
    copy = client.json('GET', f'/api/projects/{summary["id"]}')[1]
    assert [t['id'] for t in copy['tracks']] == [track_id]
    assert copy['revision'] == 1
    # Changing the copy leaves the original alone.
    client.json('PUT', f'/api/projects/{copy["id"]}', editable(copy) | {'tracks': []})
    assert len(client.json('GET', f'/api/projects/{project["id"]}')[1]['tracks']) == 1


def test_project_list_says_how_many_tracks_and_the_tempo(client: Client) -> None:
    create(client, name='Song', tempo=92)
    [summary] = client.json('GET', '/api/projects')[1]
    assert summary['tracks'] == 0 and summary['tempo'] == 92 and summary['timeSignature'] == [4, 4]


def test_an_empty_project_is_discarded(client: Client, store: Store) -> None:
    project = create(client, name='Nothing yet')
    project, _ = with_track(client, project)
    pid = project['id']
    # Closing the tab only marks it; opening it again keeps it.
    assert client.json('POST', f'/api/projects/{pid}/discard?later=1')[1] == {'discarded': True}
    client.json('POST', f'/api/projects/{pid}/open')
    assert [p['id'] for p in client.json('GET', '/api/projects')[1]] == [pid]
    # Marked and not opened again: gone when the projects are next listed.
    client.json('POST', f'/api/projects/{pid}/discard?later=1')
    assert client.json('GET', '/api/projects')[1] == []

    other = create(client)
    assert client.json('POST', f'/api/projects/{other["id"]}/discard')[1] == {'discarded': True}
    assert client.json('GET', f'/api/projects/{other["id"]}')[0] == 404


def test_a_project_with_a_recording_is_never_discarded(client: Client, store: Store) -> None:
    project = create(client)
    project, track_id = with_track(client, project)
    pid = project['id']
    # A recording that has only just started counts.
    store.create_take(pid, {'kind': 'recording', 'status': 'recording', 'track': track_id})
    assert client.json('POST', f'/api/projects/{pid}/discard')[1] == {'discarded': False}
    client.json('POST', f'/api/projects/{pid}/discard?later=1')
    assert len(client.json('GET', '/api/projects')[1]) == 1


def test_a_project_whose_recordings_were_all_deleted_is_discarded(client: Client, store: Store) -> None:
    project = create(client)
    project, track_id = with_track(client, project)
    pid = project['id']
    tid = store.add_take(
        pid, track_id, {'kind': 'recording', 'status': 'ready'}, {'start': 0.0, 'offset': 0.0, 'length': None}
    )
    project = client.json('GET', f'/api/projects/{pid}')[1]
    # The track is deleted; its recording stays on disk for undo, but the project counts as empty.
    client.json('PUT', f'/api/projects/{pid}', editable(project) | {'tracks': []})
    assert store.project(pid).take_ids() == [tid]
    assert client.json('POST', f'/api/projects/{pid}/discard')[1] == {'discarded': True}
