from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from takestack.jobs import Job, Jobs
from takestack.store import Store

from .conftest import Client, editable, with_track


@pytest.fixture
def project(client: Client) -> dict[str, Any]:
    code, project = client.json('POST', '/api/projects', {'name': 'Song'})
    assert code == 201
    return project


def new_take(client: Client, project: dict[str, Any], **extra: Any) -> tuple[dict[str, Any], str]:
    project, track_id = with_track(client, project)
    body = {
        'trackId': track_id,
        'recordStart': 0.0,
        'recordFrom': 0.0,
        'hasVideo': True,
        'browser': 'firefox',
    }
    body |= extra
    code, out = client.json('POST', f'/api/projects/{project["id"]}/takes', body)
    assert code == 201, out
    return out['project'], out['takeId']


def upload(client: Client, pid: str, tid: str, part: str, ctype: str, data: bytes = b'x' * 100) -> int:
    code, _, _ = client.request(
        'PUT', f'/api/projects/{pid}/takes/{tid}/{part}', data, {'Content-Type': ctype}
    )
    return code


def test_new_take_is_placed_with_latency_correction(client: Client, project: dict[str, Any]) -> None:
    latency = {'seconds': 0.03, 'spreadMs': 1, 'clicks': 8, 'browser': 'x', 'measured': 'today'}
    client.json('PUT', '/api/calibration/firefox', latency)
    client.json('PUT', '/api/calibration/chrome', latency | {'seconds': 0.5})
    body = editable(project) | {'latencyAdjustMs': 5}
    _, project = client.json('PUT', f'/api/projects/{project["id"]}', body)

    # A one-bar count-in at 120 BPM: the first sample is 2 s before the timeline position 4.0.
    project, take_id = new_take(client, project, recordStart=2.0, recordFrom=4.0)
    track = project['tracks'][0]
    assert track['activeTakeId'] == take_id
    [take] = track['takes']
    [clip] = take['clips']
    assert clip['start'] == 4.0
    assert clip['offset'] == pytest.approx(2.035)
    assert clip['length'] is None
    assert take['info']['status'] == 'uploading'
    assert take['info']['latency'] == pytest.approx(0.035)


def test_take_needs_a_known_track(client: Client, project: dict[str, Any]) -> None:
    body = {
        'trackId': 'aaaaaaaaaaaa',
        'recordStart': 0,
        'recordFrom': 0,
        'hasVideo': True,
        'browser': 'chrome',
    }
    code, out = client.json('POST', f'/api/projects/{project["id"]}/takes', body)
    assert code == 400
    assert 'track' in out['error']


def test_both_uploads_start_conversion(client: Client, project: dict[str, Any], jobs: Jobs) -> None:
    project, tid = new_take(client, project)
    pid = project['id']
    assert upload(client, pid, tid, 'capture', 'audio/wav') == 200
    assert client.json('GET', f'/api/projects/{pid}/takes/{tid}')[1]['status'] == 'uploading'
    assert upload(client, pid, tid, 'recording', 'video/webm;codecs=vp8,opus') == 200
    info = client.json('GET', f'/api/projects/{pid}/takes/{tid}')[1]
    assert info['status'] == 'processing'
    job = jobs.run_next(timeout=1)
    assert job is not None
    assert (job.kind, job.target, job.state) == ('convert', tid, 'done')
    # Uploading again once the take is processing is refused.
    assert upload(client, pid, tid, 'capture', 'audio/wav') == 409


def test_uploads_keep_the_original_format(client: Client, project: dict[str, Any], store: Store) -> None:
    project, tid = new_take(client, project)
    upload(client, project['id'], tid, 'recording', 'video/mp4', b'mp4data')
    assert (store.project(project['id']).take_dir(tid) / 'original.mp4').read_bytes() == b'mp4data'


@pytest.mark.parametrize(('part', 'ctype'), [('capture', 'audio/mpeg'), ('recording', 'image/png')])
def test_uploads_reject_wrong_types(client: Client, project: dict[str, Any], part: str, ctype: str) -> None:
    project, tid = new_take(client, project)
    assert upload(client, project['id'], tid, part, ctype) == 415


def test_empty_upload_is_rejected(client: Client, project: dict[str, Any]) -> None:
    project, tid = new_take(client, project)
    assert upload(client, project['id'], tid, 'capture', 'audio/wav', b'') == 400


def test_take_files_support_range_requests(client: Client, project: dict[str, Any], store: Store) -> None:
    project, tid = new_take(client, project)
    (store.project(project['id']).take_dir(tid) / 'video.mp4').write_bytes(bytes(range(100)))
    path = f'/api/projects/{project["id"]}/takes/{tid}/video'
    code, body, headers = client.request('GET', path, headers={'Range': 'bytes=10-19'})
    assert code == 206
    assert body == bytes(range(10, 20))
    assert headers['Content-Range'] == 'bytes 10-19/100'
    code, body, _ = client.request('GET', path, headers={'Range': 'bytes=-5'})
    assert body == bytes(range(95, 100))
    code, _, headers = client.request('GET', path, headers={'Range': 'bytes=200-'})
    assert code == 416
    code, body, headers = client.request('GET', path)
    assert code == 200
    assert len(body) == 100
    assert headers['Accept-Ranges'] == 'bytes'
    assert client.request('GET', f'/api/projects/{project["id"]}/takes/{tid}/original')[0] == 404


def test_import_audio_file(client: Client, project: dict[str, Any], store: Store, jobs: Jobs) -> None:
    project, track_id = with_track(client, project)
    pid = project['id']
    path = f'/api/projects/{pid}/import?name=Backing%20track.MP3&trackId={track_id}'
    code, out = client.json('POST', path, b'ID3...')
    assert code == 201
    tid = out['takeId']
    info = out['project']['tracks'][0]['takes'][0]['info']
    assert info['kind'] == 'import'
    assert info['name'] == 'Backing track'
    assert info['status'] == 'processing'
    assert (store.project(pid).imports_dir / f'{tid}.mp3').read_bytes() == b'ID3...'
    job = jobs.run_next(timeout=1)
    assert job is not None
    assert job.target == tid


def test_import_rejects_other_files(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    code, _ = client.json('POST', f'/api/projects/{project["id"]}/import?name=x.exe&trackId={track_id}', b'x')
    assert code == 415


def test_deleted_take_can_be_restored_until_the_project_is_reopened(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, tid = new_take(client, project)
    pid = project['id']
    store.update_take(pid, tid, status='ready', duration=10.0)
    take_dir = store.project(pid).take_dir(tid)

    deleted = editable(project)
    kept = deleted['tracks'][0]['takes'].pop()
    deleted['tracks'][0]['activeTakeId'] = None
    _, project = client.json('PUT', f'/api/projects/{pid}', deleted)
    assert take_dir.is_dir()

    # Undo: put the take back.
    restored = editable(project)
    restored['tracks'][0]['takes'].append(kept)
    restored['tracks'][0]['activeTakeId'] = tid
    code, project = client.json('PUT', f'/api/projects/{pid}', restored)
    assert code == 200

    # Delete again, then reopen: now the files go.
    again = editable(project)
    again['tracks'][0]['takes'] = []
    again['tracks'][0]['activeTakeId'] = None
    client.json('PUT', f'/api/projects/{pid}', again)
    code, _ = client.json('POST', f'/api/projects/{pid}/open')
    assert code == 200
    assert not take_dir.exists()


def test_clean_up_keeps_used_and_in_progress_takes(store: Store) -> None:
    project = store.create({})
    pid = project.id
    data = project.read()
    data['tracks'] = [{'id': 'bbbbbbbbbbbb', 'takes': [], 'activeTakeId': None}]
    project.write(data)
    clip = {'start': 0.0, 'offset': 0.0, 'length': None}
    used = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'ready'}, clip)
    uploading = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'uploading'}, clip)
    abandoned = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'uploading'}, clip)
    gone = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'ready'}, clip)
    (project.imports_dir / f'{gone}.mp3').write_bytes(b'x')
    (project.imports_dir / f'{used}.mp3').write_bytes(b'x')
    old = (datetime.now(UTC) - timedelta(days=2)).isoformat()
    store.update_take(pid, abandoned, created=old)
    data = project.read()
    data['tracks'][0]['takes'] = [k for k in data['tracks'][0]['takes'] if k['id'] == used]
    project.write(data)

    assert sorted(store.clean_up(pid)) == sorted([abandoned, gone])
    assert set(project.take_ids()) == {used, uploading}
    assert [f.name for f in project.imports_dir.iterdir()] == [f'{used}.mp3']


def test_clip_validation_uses_the_take_length(client: Client, project: dict[str, Any], store: Store) -> None:
    project, tid = new_take(client, project)
    store.update_take(project['id'], tid, status='ready', duration=10.0)
    body = editable(project)
    body['tracks'][0]['takes'][0]['clips'] = [{'start': 1.0, 'offset': 12.0, 'length': None}]
    code, out = client.json('PUT', f'/api/projects/{project["id"]}', body)
    assert code == 400
    assert 'after the end' in out['error']


def test_project_length_uses_active_takes(client: Client, project: dict[str, Any], store: Store) -> None:
    project, tid = new_take(client, project, recordStart=1.0, recordFrom=2.0)
    store.update_take(project['id'], tid, duration=30.0)
    [summary] = client.json('GET', '/api/projects')[1]
    # Starts at 2.0, skipping the first 1.0 s of a 30 s take.
    assert summary['length'] == pytest.approx(31.0)


def test_export_job_progress(client: Client, project: dict[str, Any], jobs: Jobs, ran: list[Job]) -> None:
    pid = project['id']
    code, job = client.json('POST', f'/api/projects/{pid}/export', {'kind': 'video', 'separate': True})
    assert code == 202
    assert job['state'] == 'queued'
    jobs.run_next(timeout=1)
    assert ran[0].params == {'format': 'video', 'separate': True}
    assert ran[0].target == 'video-separate'
    code, job = client.json('GET', f'/api/projects/{pid}/export/{job["id"]}')
    assert (code, job['state'], job['progress']) == (200, 'done', 1.0)
    assert client.json('POST', f'/api/projects/{pid}/export', {'kind': 'gif'})[0] == 400


def test_export_files_are_downloads(client: Client, project: dict[str, Any], store: Store) -> None:
    (store.project(project['id']).exports_dir / 'Song.mp4').write_bytes(b'mp4')
    code, body, headers = client.request('GET', f'/api/projects/{project["id"]}/exports/Song.mp4')
    assert (code, body) == (200, b'mp4')
    assert 'attachment' in headers['Content-Disposition']
    assert client.request('GET', f'/api/projects/{project["id"]}/exports/..%2Fproject.json')[0] == 404


def test_a_take_can_borrow_pieces_from_another_take_of_its_track(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, old = new_take(client, project)
    pid = project['id']
    track_id = project['tracks'][0]['id']
    code, out = client.json(
        'POST',
        f'/api/projects/{pid}/takes',
        {'trackId': track_id, 'recordStart': 2.0, 'recordFrom': 2.0, 'hasVideo': True, 'browser': 'chrome'},
    )
    punch = out['takeId']
    store.update_take(pid, old, status='ready', duration=10.0)
    body = editable(out['project'])
    body['tracks'][0]['takes'][1]['clips'] = [
        {'start': 0.0, 'offset': 0.0, 'length': 2.0, 'take': old},
        {'start': 2.0, 'offset': 0.0, 'length': 2.0},
        {'start': 4.0, 'offset': 4.0, 'length': None, 'take': old},
    ]
    code, saved = client.json('PUT', f'/api/projects/{pid}', body)
    assert code == 200, saved
    clips = saved['tracks'][0]['takes'][1]['clips']
    assert [c.get('take') for c in clips] == [old, None, old]
    [summary] = client.json('GET', '/api/projects')[1]
    assert summary['length'] == 10.0

    # Not from a take of another track, and not past the end of the borrowed take.
    other, _ = with_track(client, saved)
    body = editable(other)
    body['tracks'][1]['takes'] = [
        {'id': punch, 'clips': [{'start': 0, 'offset': 0, 'length': 1, 'take': old}]}
    ]
    body['tracks'][0]['takes'] = body['tracks'][0]['takes'][:1]
    body['tracks'][0]['activeTakeId'] = old
    assert 'not in the track' in client.json('PUT', f'/api/projects/{pid}', body)[1]['error']
    body = editable(other)
    body['tracks'][0]['takes'][1]['clips'][2]['offset'] = 11.0
    assert 'after the end' in client.json('PUT', f'/api/projects/{pid}', body)[1]['error']


def test_recording_again_adds_to_the_tracks_take(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, first = new_take(client, project)
    pid = project['id']
    track_id = project['tracks'][0]['id']
    store.update_take(pid, first, status='ready', duration=6.0)

    def record(start: float, duration: float) -> tuple[str, dict[str, Any]]:
        body = {
            'trackId': track_id, 'recordStart': start, 'recordFrom': start, 'hasVideo': True,
            'browser': 'chrome', 'duration': duration,
        }  # fmt: skip
        code, out = client.json('POST', f'/api/projects/{pid}/takes', body)
        assert code == 201, out
        return out['takeId'], out['project']['tracks'][0]

    # Later on the track, after the first recording: it's added as a piece, the take stays the same.
    later, track = record(8.0, 2.0)
    assert track['activeTakeId'] == first
    [take] = [k for k in track['takes'] if k['id'] == first]
    assert take['clips'] == [
        {'start': 0.0, 'offset': 0.0, 'length': None},
        {'start': 8.0, 'offset': 0.0, 'length': 2.0, 'take': later},
    ]

    # Over part of it: only the recorded stretch is replaced.
    store.update_take(pid, later, status='ready', duration=2.0)
    middle, track = record(2.0, 1.5)
    [take] = [k for k in track['takes'] if k['id'] == first]
    assert take['clips'] == [
        {'start': 0.0, 'offset': 0.0, 'length': 2.0},
        {'start': 2.0, 'offset': 0.0, 'length': 1.5, 'take': middle},
        {'start': 3.5, 'offset': 3.5, 'length': None},
        {'start': 8.0, 'offset': 0.0, 'length': 2.0, 'take': later},
    ]


def test_first_recording_on_a_track_becomes_its_take(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    body = {
        'trackId': track_id, 'recordStart': 0, 'recordFrom': 0, 'hasVideo': True, 'browser': 'chrome',
        'duration': 3.0,
    }  # fmt: skip
    _, out = client.json('POST', f'/api/projects/{project["id"]}/takes', body)
    track = out['project']['tracks'][0]
    assert track['activeTakeId'] == out['takeId']
    assert track['takes'][0]['clips'] == [{'start': 0.0, 'offset': 0.0, 'length': None}]


def test_a_busy_track_can_hold_hundreds_of_recordings(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, first = new_take(client, project)
    pid = project['id']
    store.update_take(pid, first, status='ready', duration=600.0)
    data = store.project(pid).read()
    track = data['tracks'][0]
    # 300 recordings, each added to the track's take as a 1 s piece.
    for i in range(300):
        tid = store.add_take(
            pid, track['id'], {'status': 'ready', 'duration': 1.0}, {'start': 0, 'offset': 0, 'length': None}
        )
        track['takes'].append({'id': tid, 'clips': [{'start': 0.0, 'offset': 0.0, 'length': None}]})
        track['takes'][0]['clips'].append({'start': 10.0 + i, 'offset': 0.0, 'length': 1.0, 'take': tid})
    track['activeTakeId'] = first
    body = editable(store.project(pid).payload()) | {'tracks': [track]}
    code, saved = client.json('PUT', f'/api/projects/{pid}', body)
    assert code == 200, saved
    assert len(saved['tracks'][0]['takes']) == 301
    assert len(saved['tracks'][0]['takes'][0]['clips']) == 301
