from __future__ import annotations

import base64
import os
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import numpy as np
import pytest

from takestack import recording
from takestack.jobs import Job, JobFailed, Jobs
from takestack.media import convert_runner
from takestack.store import MAX_PASSES, Store

from .conftest import Client, editable, plain, with_track


@pytest.fixture
def project(client: Client) -> dict[str, Any]:
    code, project = client.json('POST', '/api/projects', {'name': 'Song'})
    assert code == 201
    return project


def samples(seconds: float, sr: int = 48000) -> bytes:
    return np.zeros(round(seconds * sr), '<f4').tobytes()


def start(client: Client, pid: str, track_id: str, **extra: Any) -> tuple[int, Any]:
    body = {
        'trackId': track_id,
        'recordStart': 0.0,
        'recordFrom': 0.0,
        'hasVideo': True,
        'browser': 'firefox',
        'sampleRate': 48000,
        'mimeType': 'video/webm;codecs=vp8,opus',
    }
    return client.json('POST', f'/api/projects/{pid}/takes', body | extra)


def append(client: Client, pid: str, tid: str, part: str, at: int, data: bytes) -> tuple[int, Any]:
    return client.json('POST', f'/api/projects/{pid}/takes/{tid}/append/{part}?at={at}', data)


def record(client: Client, pid: str, track_id: str, seconds: float = 1.0, **extra: Any) -> tuple[str, Any]:
    """Make a recording the way the page does: start it, send its parts, finish it."""
    code, out = start(client, pid, track_id, **extra)
    assert code == 201, out
    tid = out['takeId']
    assert append(client, pid, tid, 'capture', 0, samples(seconds))[0] == 200
    assert append(client, pid, tid, 'recording', 0, b'webm')[0] == 200
    code, out = client.json('POST', f'/api/projects/{pid}/takes/{tid}/finish')
    assert code == 200, out
    return tid, out


def new_take(client: Client, project: dict[str, Any], **extra: Any) -> tuple[dict[str, Any], str]:
    project, track_id = with_track(client, project)
    tid, out = record(client, project['id'], track_id, **extra)
    return out['project'], tid


def test_new_take_is_placed_with_latency_correction(client: Client, project: dict[str, Any]) -> None:
    latency = {'seconds': 0.03, 'spreadMs': 1, 'clicks': 8, 'browser': 'x', 'measured': 'today'}
    client.json('PUT', '/api/calibration', latency)
    body = editable(project) | {'latencyAdjustMs': 5}
    _, project = client.json('PUT', f'/api/projects/{project["id"]}', body)

    # A one-bar count-in at 120 BPM: the first sample is 2 s before the timeline position 4.0.
    project, take_id = new_take(client, project, seconds=3.0, recordStart=2.0, recordFrom=4.0)
    track = project['tracks'][0]
    assert track['activeTakeId'] == take_id
    [take] = track['takes']
    [clip] = take['clips']
    assert clip['start'] == 4.0
    assert clip['offset'] == pytest.approx(2.035)
    assert clip['length'] is None
    assert take['info']['status'] == 'processing'
    assert take['info']['latency'] == pytest.approx(0.035)


def test_take_needs_a_known_track(client: Client, project: dict[str, Any]) -> None:
    code, out = start(client, project['id'], 'aaaaaaaaaaaa')
    assert code == 400
    assert 'track' in out['error']


def test_a_recording_is_saved_while_it_is_made(
    client: Client, project: dict[str, Any], store: Store, jobs: Jobs
) -> None:
    project, track_id = with_track(client, project)
    pid = project['id']
    _, out = start(client, pid, track_id)
    tid = out['takeId']
    # Not on the timeline until it's finished.
    assert client.json('GET', f'/api/projects/{pid}')[1]['tracks'][0]['takes'] == []
    assert client.json('GET', f'/api/projects/{pid}/takes/{tid}')[1]['status'] == 'recording'

    one = samples(0.5)
    assert append(client, pid, tid, 'capture', 0, one) == (200, {'size': len(one)})
    # Sending a piece again (a retry) is harmless; skipping ahead is refused with where the file ends.
    assert append(client, pid, tid, 'capture', 0, one) == (200, {'size': len(one)})
    code, body = append(client, pid, tid, 'capture', len(one) + 10, one)
    assert (code, body['size']) == (409, len(one))
    assert append(client, pid, tid, 'capture', len(one), one)[0] == 200
    assert append(client, pid, tid, 'recording', 0, b'abc')[0] == 200
    assert append(client, pid, tid, 'recording', 3, b'def')[0] == 200
    folder = store.project(pid).take_dir(tid)
    assert (folder / 'original.webm').read_bytes() == b'abcdef'

    code, out = client.json('POST', f'/api/projects/{pid}/takes/{tid}/finish')
    assert code == 200
    assert out['take']['status'] == 'processing'
    assert out['project']['tracks'][0]['activeTakeId'] == tid
    job = jobs.run_next(timeout=1)
    assert job is not None
    assert (job.kind, job.target) == ('convert', tid)
    # Finishing again is harmless; sending more is refused.
    assert client.json('POST', f'/api/projects/{pid}/takes/{tid}/finish')[0] == 200
    assert append(client, pid, tid, 'capture', 2 * len(one), one)[0] == 400


def test_recordings_keep_the_camera_format(client: Client, project: dict[str, Any], store: Store) -> None:
    project, track_id = with_track(client, project)
    tid, _ = record(client, project['id'], track_id, mimeType='video/mp4')
    assert (store.project(project['id']).take_dir(tid) / 'original.mp4').read_bytes() == b'webm'


def test_unknown_camera_formats_are_refused(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    assert start(client, project['id'], track_id, mimeType='image/png')[0] == 415


def test_an_empty_recording_is_not_placed(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    pid = project['id']
    _, out = start(client, pid, track_id)
    _, out = client.json('POST', f'/api/projects/{pid}/takes/{out["takeId"]}/finish')
    assert (out['take']['status'], out['take']['error']) == ('error', 'the recording is empty')
    assert out['project']['tracks'][0]['takes'] == []


def test_a_recording_whose_track_was_deleted_is_kept_off_the_timeline(
    client: Client, project: dict[str, Any]
) -> None:
    project, track_id = with_track(client, project)
    pid = project['id']
    _, out = start(client, pid, track_id)
    tid = out['takeId']
    append(client, pid, tid, 'capture', 0, samples(1))
    client.json('PUT', f'/api/projects/{pid}', editable(project) | {'tracks': []})
    _, out = client.json('POST', f'/api/projects/{pid}/takes/{tid}/finish')
    assert out['take']['error'] == 'its track was deleted'


def test_abandoned_recordings_are_finished(
    client: Client, project: dict[str, Any], store: Store, jobs: Jobs
) -> None:
    project, track_id = with_track(client, project)
    pid = project['id']
    started = [
        start(client, pid, track_id, recordFrom=float(i), recordStart=float(i))[1]['takeId'] for i in (0, 5)
    ]
    for tid in started:
        append(client, pid, tid, 'capture', 0, samples(2))
    # The first stopped arriving two minutes ago (a crash); the second is still being recorded.
    folder = store.project(pid).take_dir(started[0])
    old = time.time() - 120
    for f in folder.iterdir():
        os.utime(f, (old, old))

    assert recording.recover(store, jobs) == [started[0]]
    take = store.project(pid).read()['tracks'][0]['takes']
    assert [k['id'] for k in take] == [started[0]]
    assert store.project(pid).take(started[1])['status'] == 'recording'
    # Opening the project does the same, and keeps the one still being recorded.
    assert client.json('POST', f'/api/projects/{pid}/open')[0] == 200
    assert store.project(pid).take_dir(started[1]).is_dir()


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


def test_deleted_take_can_be_restored_for_a_week(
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

    # Delete again and reopen: the files stay a week, so undo still works after a reload.
    again = editable(project)
    again['tracks'][0]['takes'] = []
    again['tracks'][0]['activeTakeId'] = None
    _, project = client.json('PUT', f'/api/projects/{pid}', again)
    assert client.json('POST', f'/api/projects/{pid}/open')[0] == 200
    assert take_dir.is_dir()
    restored = editable(project)
    restored['tracks'][0]['takes'].append(kept)
    restored['tracks'][0]['activeTakeId'] = tid
    code, project = client.json('PUT', f'/api/projects/{pid}', restored)
    assert code == 200
    # Used again, it's no longer marked to go.
    client.json('POST', f'/api/projects/{pid}/open')
    assert 'unusedSince' not in store.project(pid).take(tid)

    # Unused for over a week: gone when the project is opened.
    again['revision'] = project['revision']
    client.json('PUT', f'/api/projects/{pid}', again)
    client.json('POST', f'/api/projects/{pid}/open')
    store.update_take(pid, tid, unusedSince=(datetime.now(UTC) - timedelta(days=8)).isoformat())
    client.json('POST', f'/api/projects/{pid}/open')
    assert not take_dir.exists()


def test_clean_up_keeps_used_and_in_progress_takes(store: Store) -> None:
    project = store.create({})
    pid = project.id
    data = project.read()
    data['tracks'] = [{'id': 'bbbbbbbbbbbb', 'takes': [], 'activeTakeId': None}]
    project.write(data)
    clip = {'start': 0.0, 'offset': 0.0, 'length': None}
    used = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'ready'}, clip)
    uploading = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'processing'}, clip)
    abandoned = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'recording'}, clip)
    gone = store.add_take(pid, 'bbbbbbbbbbbb', {'status': 'ready'}, clip)
    (project.imports_dir / f'{gone}.mp3').write_bytes(b'x')
    (project.imports_dir / f'{used}.mp3').write_bytes(b'x')
    old = (datetime.now(UTC) - timedelta(days=2)).isoformat()
    store.update_take(pid, abandoned, created=old)
    data = project.read()
    data['tracks'][0]['takes'] = [k for k in data['tracks'][0]['takes'] if k['id'] == used]
    project.write(data)

    # The first time they're found unused they're only marked; a week later they go.
    assert store.clean_up(pid) == []
    week_ago = (datetime.now(UTC) - timedelta(days=8)).isoformat()
    for take_id in (abandoned, gone):
        assert project.take(take_id)['unusedSince']
        store.update_take(pid, take_id, unusedSince=week_ago)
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
    project, tid = new_take(client, project, seconds=3.0, recordStart=1.0, recordFrom=2.0)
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
    store.update_take(pid, old, status='ready', duration=10.0)
    # Record into a new track, then move it into the first track's takes by hand.
    other, other_track = with_track(client, project)
    punch, out = record(client, pid, other_track, recordStart=2.0, recordFrom=2.0)
    body = editable(out['project'])
    body['tracks'][0]['takes'].append(body['tracks'][1]['takes'][0])
    body['tracks'] = body['tracks'][:1]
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

    def again(at: float, seconds: float) -> tuple[str, dict[str, Any]]:
        tid, out = record(client, pid, track_id, seconds, recordStart=at, recordFrom=at, browser='chrome')
        return tid, out['project']['tracks'][0]

    # Later on the track, after the first recording: it's added as a piece, the take stays the same.
    later, track = again(8.0, 2.0)
    assert track['activeTakeId'] == first
    [take] = [k for k in track['takes'] if k['id'] == first]
    assert plain(take['clips']) == [
        {'start': 0.0, 'offset': 0.0, 'length': None},
        {'start': 8.0, 'offset': 0.0, 'length': 2.0, 'take': later},
    ]

    # Over part of it: only the recorded stretch is replaced.
    store.update_take(pid, later, status='ready', duration=2.0)
    middle, track = again(2.0, 1.5)
    [take] = [k for k in track['takes'] if k['id'] == first]
    assert plain(take['clips']) == [
        {'start': 0.0, 'offset': 0.0, 'length': 2.0},
        {'start': 2.0, 'offset': 0.0, 'length': 1.5, 'take': middle},
        {'start': 3.5, 'offset': 3.5, 'length': None},
        {'start': 8.0, 'offset': 0.0, 'length': 2.0, 'take': later},
    ]


def test_first_recording_on_a_track_becomes_its_take(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    tid, out = record(client, project['id'], track_id, 3.0)
    track = out['project']['tracks'][0]
    assert track['activeTakeId'] == tid
    assert plain(track['takes'][0]['clips']) == [{'start': 0.0, 'offset': 0.0, 'length': None}]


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


def test_pieces_have_ids_that_they_keep(client: Client, project: dict[str, Any], store: Store) -> None:
    project, _ = new_take(client, project)
    pid = project['id']
    [piece] = project['tracks'][0]['takes'][0]['clips']
    assert len(piece['id']) == 12
    # Moving keeps the id; a piece without one gets one; a repeated one is replaced.
    body = editable(project)
    moved = {**piece, 'start': 1.0}
    body['tracks'][0]['takes'][0]['clips'] = [moved, {'start': 3.0, 'offset': 2.0, 'length': 1.0}, moved]
    _, saved = client.json('PUT', f'/api/projects/{pid}', body)
    ids = [c['id'] for c in saved['tracks'][0]['takes'][0]['clips']]
    assert ids[0] == piece['id']
    assert len(set(ids)) == 3

    # Pieces saved before ids existed get the same made-up id every time the project is read.
    data = store.project(pid).read()
    for c in data['tracks'][0]['takes'][0]['clips']:
        del c['id']
    store.project(pid).write(data)
    first = [c['id'] for c in store.project(pid).payload()['tracks'][0]['takes'][0]['clips']]
    assert first == [c['id'] for c in store.project(pid).payload()['tracks'][0]['takes'][0]['clips']]


def test_recording_round_a_loop_makes_a_version_each_time_round(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, first = new_take(client, project)
    pid = project['id']
    track_id = project['tracks'][0]['id']
    store.update_take(pid, first, status='ready', duration=6.0)

    # A loop from 2 s to 4 s, gone round twice and stopped partway through the third time.
    looped, out = record(
        client, pid, track_id, 4.5, recordStart=2.0, recordFrom=2.0, loop={'end': 4.0}, browser='chrome'
    )
    track = out['project']['tracks'][0]
    ids = [k['id'] for k in track['takes']]
    # The first take is kept as a source, with a copy of it as the version it was.
    assert ids[0] == first and ids[2] == looped and len(ids) == 5
    copy, rounds = track['takes'][1], track['takes'][3:]
    assert plain(copy['clips']) == [{'start': 0.0, 'offset': 0.0, 'length': None, 'take': first}]
    for i, version in enumerate(rounds):
        assert plain(version['clips']) == [
            {'start': 0.0, 'offset': 0.0, 'length': 2.0, 'take': first},
            {'start': 2.0, 'offset': 2.0 * i, 'length': 2.0, 'take': looped},
            {'start': 4.0, 'offset': 4.0, 'length': None, 'take': first},
        ]
    assert track['activeTakeId'] == rounds[-1]['id']

    # The page can save it back as it is.
    code, saved = client.json('PUT', f'/api/projects/{pid}', editable(out['project']))
    assert code == 200, saved


def test_a_loop_recording_stopped_in_the_first_time_round_is_added_as_usual(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, first = new_take(client, project)
    pid = project['id']
    track_id = project['tracks'][0]['id']
    store.update_take(pid, first, status='ready', duration=6.0)
    looped, out = record(
        client, pid, track_id, 1.0, recordStart=2.0, recordFrom=2.0, loop={'end': 4.0}, browser='chrome'
    )
    track = out['project']['tracks'][0]
    assert track['activeTakeId'] == first
    [take] = [k for k in track['takes'] if k['id'] == first]
    assert plain(take['clips'])[1] == {'start': 2.0, 'offset': 0.0, 'length': 1.0, 'take': looped}


def test_loop_recording_on_an_empty_track(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    looped, out = record(client, project['id'], track_id, 4.0, loop={'end': 2.0})
    track = out['project']['tracks'][0]
    assert track['takes'][0]['id'] == looped
    assert [plain(k['clips']) for k in track['takes'][1:]] == [
        [{'start': 0.0, 'offset': 0.0, 'length': 2.0, 'take': looped}],
        [{'start': 0.0, 'offset': 2.0, 'length': 2.0, 'take': looped}],
    ]


@pytest.mark.parametrize('loop', [None, {'end': 6.0}])
def test_a_recording_stopped_before_it_began_is_not_placed(
    client: Client, project: dict[str, Any], store: Store, loop: dict[str, float] | None
) -> None:
    project, first = new_take(client, project)
    pid = project['id']
    track_id = project['tracks'][0]['id']
    store.update_take(pid, first, status='ready', duration=6.0)
    # Stopped 1 s into a 2 s pre-roll.
    tid, out = record(client, pid, track_id, 1.0, recordStart=2.0, recordFrom=4.0, loop=loop)
    track = out['project']['tracks'][0]
    assert [k['id'] for k in track['takes']] == [first]
    assert track['activeTakeId'] == first
    assert store.project(pid).take(tid)['status'] == 'error'


def test_finishing_a_recording_twice_places_it_once(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, tid = new_take(client, project)
    info = store.project(project['id']).take(tid)
    store.place_take(project['id'], project['tracks'][0]['id'], tid, info['placement'], 1.0)
    [track] = store.project(project['id']).read()['tracks']
    assert [k['id'] for k in track['takes']] == [tid]


def test_a_long_loop_recording_keeps_the_last_times_round(client: Client, project: dict[str, Any]) -> None:
    project, track_id = with_track(client, project)
    _, out = record(client, project['id'], track_id, 60.0, loop={'end': 0.5})
    takes = out['project']['tracks'][0]['takes']
    assert len(takes) == 1 + MAX_PASSES
    assert takes[-1]['clips'][0]['offset'] == pytest.approx(59.5)


def test_a_version_is_never_converted(
    client: Client, project: dict[str, Any], store: Store, jobs: Jobs
) -> None:
    project, track_id = with_track(client, project)
    _, out = record(client, project['id'], track_id, 4.0, loop={'end': 2.0})
    version = out['project']['tracks'][0]['activeTakeId']
    job = Job('j', 'convert', project['id'], version, {})
    with pytest.raises(JobFailed, match='nothing to convert'):
        convert_runner(store)(job)


def test_a_ready_take_can_be_copied_for_another_track(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, tid = new_take(client, project)
    pid = project['id']
    # Not while it's converting.
    assert client.json('POST', f'/api/projects/{pid}/takes/{tid}/copy')[0] == 400
    store.update_take(pid, tid, status='ready', duration=1.0)
    code, out = client.json('POST', f'/api/projects/{pid}/takes/{tid}/copy')
    assert code == 201
    copy = out['takeId']
    assert out['take']['copiedFrom'] == tid and out['take']['duration'] == 1.0
    folder = store.project(pid).take_dir(copy)
    original = store.project(pid).take_dir(tid)
    assert (folder / 'capture.f32').stat().st_ino == (original / 'capture.f32').stat().st_ino

    # A second track can use it.
    project, _ = with_track(client, client.json('GET', f'/api/projects/{pid}')[1])
    body = editable(project)
    body['tracks'][1]['takes'] = [{'id': copy, 'clips': [{'start': 2.0, 'offset': 0.0, 'length': None}]}]
    body['tracks'][1]['activeTakeId'] = copy
    code, saved = client.json('PUT', f'/api/projects/{pid}', body)
    assert code == 200, saved


def test_a_duplicate_converts_the_takes_that_were_still_converting(
    client: Client, project: dict[str, Any], jobs: Jobs
) -> None:
    project, tid = new_take(client, project)
    code, copy = client.json('POST', f'/api/projects/{project["id"]}/duplicate')
    assert code == 201
    waiting = [j for j in jobs._jobs.values() if j.kind == 'convert' and j.project_id == copy['id']]
    assert [j.target for j in waiting] == [tid]


def test_cancelling_a_waiting_export_removes_its_labels(
    client: Client, project: dict[str, Any], store: Store
) -> None:
    project, _ = new_take(client, project)
    pid = project['id']
    label = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\nrest').decode()
    track_id = project['tracks'][0]['id']
    _, job = client.json(
        'POST', f'/api/projects/{pid}/export', {'kind': 'video', 'labels': {track_id: label}}
    )
    assert list((store.root / 'tmp').glob('labels-*'))
    # Asking again gives the same export, without a second set of labels.
    _, again = client.json(
        'POST', f'/api/projects/{pid}/export', {'kind': 'video', 'labels': {track_id: label}}
    )
    assert again['id'] == job['id'] and len(list((store.root / 'tmp').glob('labels-*'))) == 1
    # A loop-only export of another stretch is a different one.
    other = {'kind': 'video', 'range': {'start': 1.0, 'end': 2.0}}
    assert client.json('POST', f'/api/projects/{pid}/export', other)[1]['id'] != job['id']

    code, cancelled = client.json('DELETE', f'/api/projects/{pid}/export/{job["id"]}')
    assert code == 200 and cancelled['state'] == 'cancelled'
    assert not list((store.root / 'tmp').glob('labels-*'))


def test_each_pair_of_devices_has_its_own_calibration(client: Client, project: dict[str, Any]) -> None:
    def calibrate(seconds: float, devices: str | None = None) -> None:
        body = {'seconds': seconds, 'spreadMs': 1, 'clicks': 8, 'browser': 'x', 'measured': 'today'}
        assert (
            client.json('PUT', '/api/calibration', body | ({'devices': devices} if devices else {}))[0] == 200
        )

    calibrate(0.07, 'MacBook Pro Microphone | MacBook Pro Speakers')
    calibrate(0.01, 'Scarlett 2i2 USB | Scarlett 2i2 USB')
    settings = client.json('GET', '/api/settings')[1]
    assert set(settings['calibrations']) == {
        'MacBook Pro Microphone | MacBook Pro Speakers',
        'Scarlett 2i2 USB | Scarlett 2i2 USB',
    }
    project, track_id = with_track(client, project)
    pid = project['id']

    def latency(devices: str | None) -> float:
        code, out = start(client, pid, track_id, **({'devices': devices} if devices else {}))
        assert code == 201
        return client.json('GET', f'/api/projects/{pid}/takes/{out["takeId"]}')[1]['latency']

    assert latency('Scarlett 2i2 USB | Scarlett 2i2 USB') == pytest.approx(0.01)
    assert latency('MacBook Pro Microphone | MacBook Pro Speakers') == pytest.approx(0.07)
    # Devices with none of their own use the last one made.
    assert latency('Something else | Other') == pytest.approx(0.01)
    assert latency(None) == pytest.approx(0.01)
