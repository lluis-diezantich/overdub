from __future__ import annotations

import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

from takestack.jobs import Job, JobFailed
from takestack.media import SR, compute_peaks, convert_runner, decode, detect_clicks, find_offset, write_wav
from takestack.store import Store

from .conftest import Client

rng = np.random.default_rng(1)


def clicks(times: list[float], length: float, delay: float = 0.0, noise: float = 0.002) -> np.ndarray:
    """A recording of short clicks, as a microphone would hear them: late, with ringing and noise."""
    out = rng.normal(0, noise, int(length * SR)).astype(np.float32)
    ring = (np.sin(np.arange(480) * 2 * np.pi * 2000 / SR) * np.exp(-np.arange(480) / 60)).astype(np.float32)
    for t in times:
        i = round((t + delay) * SR)
        out[i : i + len(ring)] += 0.5 * ring[: len(out) - i]
    return out


def test_detect_clicks_measures_the_delay() -> None:
    times = [0.5 + 0.5 * i for i in range(16)]
    result = detect_clicks(clicks(times, 9.0, delay=0.0234), SR, times)
    assert result['found'] == 16
    assert result['latencyMs'] == pytest.approx(23.4, abs=0.1)
    assert result['spreadMs'] < 0.1


def test_detect_clicks_skips_missing_clicks_and_outliers() -> None:
    times = [0.5 + 0.5 * i for i in range(10)]
    audio = clicks(times[:8], 6.0, delay=0.015)
    # A knock 100 ms after the 9th click's time, which should not count.
    audio += clicks([times[8] + 0.1], 6.0, noise=0)
    result = detect_clicks(audio, SR, times)
    assert result['found'] == 8
    assert result['latencyMs'] == pytest.approx(15, abs=0.1)


def test_detect_clicks_in_silence_finds_nothing() -> None:
    assert detect_clicks(np.zeros(SR * 3, np.float32), SR, [0.5, 1.0])['found'] == 0


def test_find_offset_matches_the_same_microphone() -> None:
    capture = rng.normal(0, 0.1, SR * 5).astype(np.float32)
    ref = np.concatenate([rng.normal(0, 0.1, 12345).astype(np.float32), capture])
    lag, confidence = find_offset(capture, ref, SR, estimate=0.2)
    assert lag == 12345 / SR
    assert confidence > 0.99


def test_find_offset_refuses_a_steady_tone() -> None:
    tone = np.sin(np.arange(SR * 3) * 2 * np.pi * 440 / SR).astype(np.float32)
    _, confidence = find_offset(tone[1000:], tone, SR, estimate=0.0)
    assert confidence == 0.0


def test_peaks_are_block_maxima() -> None:
    audio = np.zeros(SR + 100, np.float32)
    audio[5] = -0.5
    audio[SR + 50] = 0.25
    peaks = compute_peaks(audio)
    assert len(peaks) == 101
    assert peaks[0] == 0.5
    assert peaks[-1] == 0.25


def make_recording(path: Path, capture: np.ndarray, media_offset: float, flash_at: float) -> None:
    """A camera file with `capture` as audio from `media_offset` s on, and one white frame at `flash_at`."""
    audio = path.with_suffix('.src.wav')
    write_wav(
        audio, np.concatenate([rng.normal(0, 0.002, int(media_offset * SR)).astype(np.float32), capture])
    )
    length = media_offset + len(capture) / SR
    subprocess.run(
        [
            'ffmpeg', '-v', 'error', '-y',
            '-f', 'lavfi', '-i', f'color=black:size=320x240:rate=30:duration={length}',
            '-i', str(audio),
            '-vf', f"drawbox=c=white:t=fill:enable='between(t,{flash_at - 0.01},{flash_at + 0.02})'",
            '-c:v', 'libvpx', '-b:v', '500k', '-c:a', 'libopus', '-shortest', str(path),
        ],
        check=True,
    )  # fmt: skip
    audio.unlink()


def brightest_frame(path: Path) -> int:
    raw = subprocess.run(
        [
            'ffmpeg',
            '-v',
            'error',
            '-i',
            str(path),
            '-vf',
            'scale=8:8',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'gray',
            '-',
        ],
        capture_output=True,
        check=True,
    ).stdout
    frames = np.frombuffer(raw, np.uint8).reshape(-1, 64).mean(axis=1)
    return int(np.argmax(frames))


@pytest.fixture
def recording(store: Store) -> tuple[Store, str, str]:
    project = store.create({})
    data = project.read()
    data['tracks'] = [{'id': 'bbbbbbbbbbbb', 'takes': [], 'activeTakeId': None}]
    project.write(data)
    info = {'kind': 'recording', 'status': 'processing', 'hasVideo': True, 'mediaStart': -0.25}
    take_id = store.add_take(project.id, 'bbbbbbbbbbbb', info, {'start': 0, 'offset': 0, 'length': None})
    return store, project.id, take_id


def test_recording_video_is_lined_up_with_the_captured_audio(recording: tuple[Store, str, str]) -> None:
    store, pid, tid = recording
    folder = store.project(pid).take_dir(tid)
    capture = clicks([0.5, 1.0, 1.5, 2.0], 3.0, noise=0.01)
    write_wav(folder / 'capture.wav', capture)
    # The camera started 0.3 s before the capture; the page's clock guessed 0.25 s.
    make_recording(folder / 'original.webm', capture, media_offset=0.3, flash_at=0.3 + 1.0)

    convert_runner(store)(Job('j', 'convert', pid, tid))

    info = store.project(pid).take(tid)
    assert info['status'] == 'ready'
    assert info['duration'] == pytest.approx(3.0)
    assert info['videoSync'] == 'matched'
    # Opus delays the audio a little; anything within a few ms is far below one video frame.
    assert info['videoShift'] == pytest.approx(0.3, abs=0.005)
    assert brightest_frame(folder / 'video.mp4') == 30
    assert decode(folder / 'audio.wav').shape == capture.shape
    peaks = json.loads((folder / 'peaks.json').read_text())
    assert peaks['rate'] == 100
    assert len(peaks['peaks']) == 300


def test_failed_conversion_is_shown_on_the_take(recording: tuple[Store, str, str]) -> None:
    store, pid, tid = recording
    write_wav(store.project(pid).take_dir(tid) / 'capture.wav', np.zeros(10, np.float32))
    with pytest.raises(JobFailed):
        convert_runner(store)(Job('j', 'convert', pid, tid))
    info = store.project(pid).take(tid)
    assert (info['status'], info['error']) == ('error', 'the recording is empty')


def test_import_is_converted_to_the_internal_format(store: Store, tmp_path: Path) -> None:
    project = store.create({})
    data = project.read()
    data['tracks'] = [{'id': 'bbbbbbbbbbbb', 'takes': [], 'activeTakeId': None}]
    project.write(data)
    info = {'kind': 'import', 'status': 'processing', 'hasVideo': False}
    tid = store.add_take(project.id, 'bbbbbbbbbbbb', info, {'start': 0, 'offset': 0, 'length': None})
    store.update_take(project.id, tid, original=f'{tid}.mp3')
    subprocess.run(
        ['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=440:sample_rate=44100:duration=2',
         '-ac', '2', '-b:a', '128k', str(project.imports_dir / f'{tid}.mp3')],
        check=True,
    )  # fmt: skip

    convert_runner(store)(Job('j', 'convert', project.id, tid))

    info = project.take(tid)
    assert info['status'] == 'ready'
    assert info['channels'] == 2
    assert info['duration'] == pytest.approx(2.0, abs=0.05)
    assert decode(project.take_dir(tid) / 'audio.wav', channels=2).shape[1] == 2
    assert (project.imports_dir / f'{tid}.mp3').is_file()


def test_calibrate_endpoint(client: Client, tmp_path: Path) -> None:
    times = [0.5, 1.0, 1.5, 2.0]
    path = tmp_path / 'cal.wav'
    write_wav(path, clicks(times, 3.0, delay=0.031))
    query = ','.join(str(t) for t in times)
    code, body, _ = client.request(
        'POST', f'/api/calibrate?times={query}', path.read_bytes(), {'Content-Type': 'audio/wav'}
    )
    result = json.loads(body)
    assert code == 200
    assert result['found'] == 4
    assert result['latencyMs'] == pytest.approx(31, abs=0.1)
    assert client.request('POST', '/api/calibrate?times=a', b'x', {'Content-Type': 'audio/wav'})[0] == 400


def test_streamed_recording_is_resampled_and_keeps_its_sound_without_video(
    recording: tuple[Store, str, str],
) -> None:
    store, pid, tid = recording
    folder = store.project(pid).take_dir(tid)
    # Raw samples at 44.1 kHz, as streamed; the camera file never arrived.
    (folder / 'capture.f32').write_bytes(clicks([0.5], 2.0)[:88200].astype('<f4').tobytes())
    store.update_take(pid, tid, sampleRate=44100)
    (folder / 'original.webm').write_bytes(b'')

    convert_runner(store)(Job('j', 'convert', pid, tid))

    info = store.project(pid).take(tid)
    assert info['status'] == 'ready'
    assert info['hasVideo'] is False
    assert info['duration'] == pytest.approx(2.0, abs=0.01)
    assert not (folder / 'video.mp4').exists()
