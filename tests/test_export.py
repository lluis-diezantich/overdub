from __future__ import annotations

import base64
import json
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from takestack.export import export_runner, file_name, grid_layout, mix, plan, thumbnail
from takestack.jobs import Job, JobCancelled, JobFailed, Jobs
from takestack.media import SR, convert_runner, decode, read_wav, write_wav
from takestack.store import Project, Store

from .conftest import Client
from .test_media import clicks, make_recording

FADE_SAMPLES = round(0.005 * SR)


def track(i: int, **fields: Any) -> dict[str, Any]:
    return {
        'id': f'{i:012x}',
        'name': f'Track {i + 1}',
        'muted': False,
        'solo': False,
        'volume': 1.0,
        'gridSlot': i,
        'activeTakeId': None,
        'takes': [],
        **fields,
    }


def project_with(store: Store, *tracks: dict[str, Any]) -> Project:
    project = store.create({'name': 'Song: "one"/two'})
    data = project.read()
    data['tracks'] = list(tracks)
    project.write(data)
    return project


def audio_take(store: Store, project: Project, track_id: str, audio: np.ndarray, clip: dict[str, Any]) -> str:
    info = {
        'kind': 'import',
        'status': 'ready',
        'hasVideo': False,
        'duration': len(audio) / SR,
        'channels': audio.ndim,
    }
    take_id = store.add_take(project.id, track_id, info, clip)
    write_wav(project.take_dir(take_id) / 'audio.wav', audio)
    return take_id


def test_mix_places_takes_at_their_clip_positions_and_volumes(store: Store) -> None:
    project = project_with(store, track(0, volume=0.5), track(1))
    ones = np.ones(3 * SR, np.float32)
    audio_take(store, project, track(0)['id'], ones * 0.5, {'start': 1.0, 'offset': 0.5, 'length': 1.0})
    stereo = np.stack([np.full(SR, 0.1), np.full(SR, -0.1)], axis=1).astype(np.float32)
    audio_take(store, project, track(1)['id'], stereo, {'start': 1.5, 'offset': 0.0, 'length': None})

    out = mix(plan(project))

    f = FADE_SAMPLES
    assert out.shape == (round(2.5 * SR), 2)
    assert np.all(out[:SR] == 0)
    assert np.allclose(out[SR + f : round(1.5 * SR)], 0.25)
    assert np.allclose(out[round(1.5 * SR) + f : 2 * SR - f], [0.35, 0.15])
    assert np.allclose(out[2 * SR + f : -f], [0.1, -0.1])
    # Every piece fades in and out over 5 ms.
    assert out[SR, 0] == 0
    assert out[SR + f // 2, 0] == pytest.approx(0.125, abs=0.002)
    assert abs(out[-1, 0]) < 0.001


def test_plan_follows_mute_and_solo(store: Store) -> None:
    project = project_with(store, track(0), track(1, muted=True), track(2), track(3))
    clip = {'start': 0.0, 'offset': 0.0, 'length': None}
    for i in range(3):
        audio_take(store, project, track(i)['id'], np.zeros(SR, np.float32), clip)
    assert [p.track_id for p in plan(project)] == [track(0)['id'], track(2)['id']]

    data = project.read()
    data['tracks'][2]['solo'] = True
    project.write(data)
    assert [p.track_id for p in plan(project)] == [track(2)['id']]


def test_export_waits_for_conversions(store: Store) -> None:
    project = project_with(store, track(0))
    store.add_take(
        project.id, track(0)['id'], {'status': 'processing'}, {'start': 0, 'offset': 0, 'length': None}
    )
    with pytest.raises(JobFailed, match='still being converted'):
        plan(project)


def test_audio_export_is_the_exact_mix(store: Store) -> None:
    project = project_with(store, track(0))
    audio = clicks([0.2, 0.7], 1.0)
    audio_take(store, project, track(0)['id'], audio, {'start': 0.25, 'offset': 0.0, 'length': None})

    result = export_runner(store)(Job('j', 'export', project.id, 'audio', {'format': 'audio'}))

    out = decode(project.exports_dir / result['file'], channels=2)
    assert result['file'].startswith('Song one two ')
    assert result['clipped'] is False
    f = FADE_SAMPLES
    assert np.array_equal(out[round(0.25 * SR) + f : -f, 0], audio[f:-f])
    assert not any(f.name.startswith('.') for f in project.exports_dir.iterdir())


def test_nothing_to_export(store: Store) -> None:
    project = project_with(store, track(0, muted=True))
    with pytest.raises(JobFailed, match='nothing to export'):
        export_runner(store)(Job('j', 'export', project.id, 'audio', {'format': 'audio'}))


def recorded_take(store: Store, project: Project, track_id: str, flash_at: float) -> str:
    """A converted camera take with a white frame `flash_at` seconds into the take."""
    info = {'kind': 'recording', 'status': 'processing', 'hasVideo': True, 'mediaStart': -0.3}
    take_id = store.add_take(project.id, track_id, info, {'start': 0, 'offset': 0, 'length': None})
    folder = project.take_dir(take_id)
    capture = clicks([0.5, 1.5, 2.5], 4.0, noise=0.01)
    write_wav(folder / 'capture.wav', capture)
    make_recording(folder / 'original.webm', capture, media_offset=0.3, flash_at=0.3 + flash_at)
    convert_runner(store)(Job('c', 'convert', project.id, take_id))
    return take_id


def brightness(path: Path, crop: str) -> np.ndarray:
    raw = subprocess.run(
        ['ffmpeg', '-v', 'error', '-i', str(path), '-vf', f'crop={crop},scale=8:8',
         '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
        capture_output=True, check=True,
    ).stdout  # fmt: skip
    return np.frombuffer(raw, np.uint8).reshape(-1, 64).mean(axis=1)


def test_video_export_places_each_tile_in_time(store: Store) -> None:
    project = project_with(store, track(0), track(1))
    left = recorded_take(store, project, track(0)['id'], flash_at=1.0)
    right = recorded_take(store, project, track(1)['id'], flash_at=2.0)
    data = project.read()
    # The left take starts 2 s in, skipping 0.5 s: its flash is at 2.5 s. The right one is untouched: 2.0 s.
    data['tracks'][0]['takes'][0]['clips'] = [{'start': 2.0, 'offset': 0.5, 'length': 3.0}]
    project.write(data)
    assert project.take(left)['videoSync'] == project.take(right)['videoSync'] == 'matched'

    job = Job('j', 'export', project.id, 'video', {'format': 'video'})
    result = export_runner(store)(job)

    out = project.exports_dir / result['file']
    meta = json.loads(
        subprocess.run(
            ['ffprobe', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(out)],
            capture_output=True, check=True,
        ).stdout
    )  # fmt: skip
    video, audio = sorted(meta['streams'], key=lambda s: s['codec_type'] != 'video')
    assert (video['codec_name'], video['width'], video['height']) == ('h264', 1920, 1080)
    assert audio['codec_name'] == 'aac'
    assert float(meta['format']['duration']) == pytest.approx(5.0, abs=0.1)
    assert job.progress > 0.9
    assert int(np.argmax(brightness(out, '960:1080:0:0'))) == 75
    assert int(np.argmax(brightness(out, '960:1080:960:0'))) == 60
    # Before its clip starts the left tile shows its first frame, dimmed.
    assert brightness(out, '960:1080:0:0')[30] < 40


def test_split_take_exports_each_piece_at_its_position(store: Store) -> None:
    project = project_with(store, track(0))
    take_id = recorded_take(store, project, track(0)['id'], flash_at=1.0)
    data = project.read()
    # Keep the first 0.8 s where it is, and move the rest (with the flash at 1.0 s) to start at 2.0 s.
    data['tracks'][0]['takes'][0]['clips'] = [
        {'start': 0.0, 'offset': 0.0, 'length': 0.8},
        {'start': 2.0, 'offset': 0.8, 'length': 1.5},
    ]
    project.write(data)
    assert project.take(take_id)['placement'] == {'start': 0, 'offset': 0, 'length': None}

    result = export_runner(store)(Job('j', 'export', project.id, 'video', {'format': 'video'}))

    frames = brightness(project.exports_dir / result['file'], '1920:1080:0:0')
    assert len(frames) == pytest.approx(105, abs=1)
    assert int(np.argmax(frames)) == 66
    # Between the pieces the tile holds the first piece's last frame, dimmed.
    assert frames[45] < frames[10] / 2 + 1


def test_labels_are_overlaid(client: Client, store: Store, jobs: Jobs, tmp_path: Path) -> None:
    project = project_with(store, track(0))
    recorded_take(store, project, track(0)['id'], flash_at=1.0)
    png = tmp_path / 'label.png'
    subprocess.run(
        ['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=200x40', '-frames:v', '1', str(png)],
        check=True,
    )
    label = 'data:image/png;base64,' + base64.b64encode(png.read_bytes()).decode()
    bad = {'kind': 'video', 'labels': {track(0)['id']: label, track(1)['id']: 'data:image/png;base64,AAAA'}}
    assert client.json('POST', f'/api/projects/{project.id}/export', bad)[0] == 400
    # Nothing is left behind by a refused export.
    assert not list((store.root / 'tmp').glob('labels-*'))

    body = {'kind': 'video', 'labels': {track(0)['id']: label}}
    code, public = client.json('POST', f'/api/projects/{project.id}/export', body)
    assert code == 202
    job = jobs.get(public['id'])
    assert job is not None
    labels_dir = Path(job.params['labelsDir'])
    result = export_runner(store)(job)

    out = project.exports_dir / result['file']
    # One tile fills the frame; the label sits 16 px in from its bottom-left corner.
    assert brightness(out, '200:40:16:1024')[0] > 240
    assert brightness(out, '200:40:400:500')[0] < 40
    assert not labels_dir.exists()


def test_grid_layout_matches_the_page() -> None:
    assert [grid_layout(n) for n in range(1, 9)] == [
        (1, 1),
        (2, 1),
        (2, 2),
        (2, 2),
        (3, 2),
        (3, 2),
        (4, 2),
        (4, 2),
    ]


def test_export_file_names_are_safe() -> None:
    when = datetime(2026, 11, 30, 9, 5)
    assert file_name('../My song?', 'mp4', when) == 'My song 2026-11-30 09-05.mp4'
    assert file_name('???', 'wav', when) == 'export 2026-11-30 09-05.wav'


def test_punch_in_exports_the_old_take_around_the_new_one(store: Store) -> None:
    project = project_with(store, track(0))
    ones = np.full(4 * SR, 0.5, np.float32)
    old = audio_take(store, project, track(0)['id'], ones, {'start': 0.0, 'offset': 0.0, 'length': None})
    new = audio_take(store, project, track(0)['id'], -ones, {'start': 1.0, 'offset': 0.0, 'length': 1.0})
    data = project.read()
    data['tracks'][0]['takes'][1]['clips'] = [
        {'start': 0.0, 'offset': 0.0, 'length': 1.0, 'take': old},
        {'start': 1.0, 'offset': 0.0, 'length': 1.0},
        {'start': 2.0, 'offset': 2.0, 'length': None, 'take': old},
    ]
    data['tracks'][0]['activeTakeId'] = new
    project.write(data)

    out = mix(plan(project))

    f = FADE_SAMPLES
    assert out.shape[0] == 4 * SR
    assert np.allclose(out[f : SR - f], 0.5)
    assert np.allclose(out[SR + f : 2 * SR - f], -0.5)
    assert np.allclose(out[2 * SR + f : 4 * SR - f], 0.5)


def test_each_track_exports_on_its_own_with_its_own_sound(store: Store) -> None:
    project = project_with(store, track(0, name='Bass'), track(1, name='Voice/1'))
    recorded_take(store, project, track(0)['id'], flash_at=1.0)
    recorded_take(store, project, track(1)['id'], flash_at=2.0)
    data = project.read()
    # Bass starts 2 s in, so the project is 5 s long and the voice ends at 4 s.
    data['tracks'][0]['takes'][0]['clips'] = [{'start': 2.0, 'offset': 0.5, 'length': 3.0}]
    project.write(data)

    job = Job('j', 'export', project.id, 'video-separate', {'format': 'video', 'separate': True})
    result = export_runner(store)(job)

    names = [f['file'] for f in result['files']]
    assert len(names) == 2
    assert names[0].endswith(' - Bass.mp4')
    assert names[1].endswith(' - Voice 1.mp4')
    bass, voice = (project.exports_dir / n for n in names)
    for path in (bass, voice):
        meta = json.loads(
            subprocess.run(
                ['ffprobe', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(path)],
                capture_output=True, check=True,
            ).stdout
        )  # fmt: skip
        video = next(s for s in meta['streams'] if s['codec_type'] == 'video')
        assert (video['width'], video['height']) == (1920, 1080)
        assert float(meta['format']['duration']) == pytest.approx(5.0, abs=0.1)
    # Each file has only its own track's sound: the bass is silent until it starts at 2 s.
    bass_audio = decode(bass)
    voice_audio = decode(voice)
    assert np.abs(bass_audio[: int(1.8 * SR)]).max() < 0.01
    assert np.abs(voice_audio[: int(1.8 * SR)]).max() > 0.1
    assert int(np.argmax(brightness(bass, '1920:1080:0:0'))) == 75
    assert int(np.argmax(brightness(voice, '1920:1080:0:0'))) == 60
    assert job.progress > 0.9


def test_each_track_exports_as_its_own_wav(store: Store) -> None:
    project = project_with(
        store, track(0, name='Bass'), track(1, name='Keys'), track(2, name='Off', muted=True)
    )
    ones = np.full(SR, 0.5, np.float32)
    audio_take(store, project, track(0)['id'], ones, {'start': 1.0, 'offset': 0.0, 'length': None})
    audio_take(store, project, track(1)['id'], -ones, {'start': 0.0, 'offset': 0.0, 'length': None})
    audio_take(store, project, track(2)['id'], ones, {'start': 0.0, 'offset': 0.0, 'length': None})

    job = Job('j', 'export', project.id, 'audio-separate', {'format': 'audio', 'separate': True})
    result = export_runner(store)(job)

    names = [f['file'] for f in result['files']]
    assert [n.rsplit(' - ', 1)[1] for n in names] == ['Bass.wav', 'Keys.wav']
    bass, keys = (decode(project.exports_dir / n, channels=2) for n in names)
    f = FADE_SAMPLES
    # Both as long as the project (2 s), each with only its own sound where it is on the timeline.
    assert bass.shape == keys.shape == (2 * SR, 2)
    assert np.all(bass[:SR] == 0)
    assert np.allclose(bass[SR + f : -f], 0.5)
    assert np.allclose(keys[f : SR - f], -0.5)
    assert np.all(keys[SR:] == 0)


def test_tracks_with_the_same_name_export_to_different_files(store: Store) -> None:
    project = project_with(store, track(0, name='Vox!'), track(1, name='Vox?'))
    ones = np.full(SR, 0.5, np.float32)
    for i in range(2):
        audio_take(store, project, track(i)['id'], ones, {'start': 0.0, 'offset': 0.0, 'length': None})
    job = Job('j', 'export', project.id, 'audio-separate', {'format': 'audio', 'separate': True})
    names = [f['file'] for f in export_runner(store)(job)['files']]
    assert [n.rsplit(' - ', 1)[1] for n in names] == ['Vox.wav', 'Vox 2.wav']
    assert all((project.exports_dir / n).is_file() for n in names)


def test_wav_files_of_our_own_are_mapped_not_decoded(tmp_path: Path) -> None:
    stereo = np.stack([np.linspace(-1, 1, SR, dtype=np.float32), np.zeros(SR, np.float32)], axis=1)
    write_wav(tmp_path / 'a.wav', stereo)
    mapped = read_wav(tmp_path / 'a.wav', 2)
    assert isinstance(mapped, np.memmap)
    assert np.array_equal(mapped, stereo)
    # Asked for another layout, it falls back to ffmpeg.
    assert read_wav(tmp_path / 'a.wav', 1).shape == (SR,)


def test_project_thumbnail_is_the_video_grid(client: Client, store: Store) -> None:
    project = project_with(store, track(0), track(1))
    assert thumbnail(project) is None
    assert client.request('GET', f'/api/projects/{project.id}/thumbnail')[0] == 404
    recorded_take(store, project, track(0)['id'], flash_at=1.0)
    recorded_take(store, project, track(1)['id'], flash_at=3.0)
    # The picture is taken 1 s into each first piece: the left one shows its flash, the right one doesn't.
    path = thumbnail(project)
    assert path is not None and path.is_file()
    left, right = brightness(path, '200:220:20:20')[0], brightness(path, '200:220:260:20')[0]
    assert left > 200 > right
    # Kept until the pictures change.
    assert thumbnail(project) == path
    code, body, _ = client.request('GET', f'/api/projects/{project.id}/thumbnail')
    assert code == 200 and body[:2] == b'\xff\xd8'


def test_exporting_only_the_loop(store: Store) -> None:
    project = project_with(store, track(0))
    audio = clicks([0.2, 0.7, 1.2, 1.7], 2.0)
    audio_take(store, project, track(0)['id'], audio, {'start': 1.0, 'offset': 0.0, 'length': None})
    params = {'format': 'audio', 'range': {'start': 1.5, 'end': 4.0}}
    result = export_runner(store)(Job('j', 'export', project.id, 'audio-range', params))
    out = decode(project.exports_dir / result['file'], channels=2)
    # As long as the range; the take from 0.5 s into it, then silence after it ends at 3 s on the timeline.
    assert out.shape == (round(2.5 * SR), 2)
    f = FADE_SAMPLES
    assert np.allclose(out[f : SR + SR // 2 - f, 0], audio[SR // 2 + f : 2 * SR - f])
    assert np.all(out[round(1.5 * SR) :] == 0)

    with pytest.raises(JobFailed, match='the loop is empty'):
        export_runner(store)(
            Job(
                'k',
                'export',
                project.id,
                'audio-range',
                {'format': 'audio', 'range': {'start': 10.0, 'end': 12.0}},
            )
        )


def test_exports_in_the_same_minute_dont_replace_each_other(store: Store) -> None:
    project = project_with(store, track(0))
    audio_take(
        store,
        project,
        track(0)['id'],
        np.full(SR, 0.5, np.float32),
        {'start': 0.0, 'offset': 0.0, 'length': None},
    )
    run = export_runner(store)
    first = run(Job('a', 'export', project.id, 'audio', {'format': 'audio'}))['file']
    second = run(Job('b', 'export', project.id, 'audio', {'format': 'audio'}))['file']
    assert first != second
    assert (project.exports_dir / first).is_file() and (project.exports_dir / second).is_file()


def test_a_cancelled_export_of_separate_tracks_leaves_no_files(store: Store) -> None:
    project = project_with(store, track(0, name='A'), track(1, name='B'))
    for i in range(2):
        audio_take(
            store,
            project,
            track(i)['id'],
            np.full(SR, 0.5, np.float32),
            {'start': 0.0, 'offset': 0.0, 'length': None},
        )
    job = Job('j', 'export', project.id, 'audio-separate', {'format': 'audio', 'separate': True})
    reports = job.report

    def cancel_after_first(progress: float) -> None:
        reports(progress)
        if progress > 0.5:
            job.cancelled = True

    job.report = cancel_after_first  # type: ignore[method-assign]
    with pytest.raises(JobCancelled):
        export_runner(store)(job)
    assert list(project.exports_dir.iterdir()) == []


def test_a_thumbnail_that_cannot_be_made_is_left_out(store: Store) -> None:
    project = project_with(store, track(0))
    take_id = recorded_take(store, project, track(0)['id'], flash_at=1.0)
    (project.take_dir(take_id) / 'video.mp4').write_bytes(b'broken')
    assert thumbnail(project) is None
