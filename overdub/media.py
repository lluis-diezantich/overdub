from __future__ import annotations

import json
import logging
import shutil
import struct
import subprocess
from pathlib import Path
from typing import Any

import numpy as np

from .jobs import Job, JobCancelled, JobFailed
from .store import Project, Store

log = logging.getLogger(__name__)

SR = 48000
PEAKS_PER_SECOND = 100
PREVIEW_HEIGHT = 480
PREVIEW_FPS = 30
INSTALL_HINT = 'ffmpeg was not found. Install it with Homebrew: brew install ffmpeg'
# Below this normalised correlation the camera's audio doesn't clearly match the captured audio.
MIN_SYNC_CONFIDENCE = 0.3


def ffmpeg_status() -> dict[str, Any]:
    path = shutil.which('ffmpeg')
    if path is None or shutil.which('ffprobe') is None:
        return {'ffmpeg': False, 'message': INSTALL_HINT}
    out = subprocess.run([path, '-version'], capture_output=True, text=True, check=False).stdout
    return {'ffmpeg': True, 'version': out.split('\n', 1)[0]}


def run(cmd: list[str]) -> bytes:
    res = subprocess.run(cmd, capture_output=True, check=False)
    if res.returncode != 0:
        log.error('ffmpeg failed: %s\n%s', ' '.join(cmd), res.stderr.decode(errors='replace')[-2000:])
        raise JobFailed('the file could not be converted (see the server log)')
    return res.stdout


def probe(path: Path) -> dict[str, Any]:
    out = run(['ffprobe', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(path)])
    return json.loads(out)


def decode(path: Path, channels: int = 1, sr: int = SR, limit: float | None = None) -> np.ndarray:
    """Decode the first audio stream to float32 samples, shape (n,) for mono or (n, channels); with
    `limit`, only its first `limit` seconds."""
    cmd = ['ffmpeg', '-v', 'error', '-i', str(path), '-vn', '-map', '0:a:0']
    if limit is not None:
        cmd += ['-t', f'{max(limit, 0.001):.3f}']
    out = run([*cmd, '-ac', str(channels), '-ar', str(sr), '-f', 'f32le', '-'])
    data = np.frombuffer(out, dtype='<f4')
    return data if channels == 1 else data.reshape(-1, channels)


def decode_raw(path: Path, sample_rate: int, sr: int = SR) -> np.ndarray:
    """Mono 32-bit float samples as streamed from the page, resampled to `sr`."""
    if sample_rate == sr:
        return np.fromfile(path, dtype='<f4')
    cmd = ['ffmpeg', '-v', 'error', '-f', 'f32le', '-ar', str(sample_rate), '-ac', '1', '-i', str(path)]
    out = run([*cmd, '-ar', str(sr), '-f', 'f32le', '-'])
    return np.frombuffer(out, dtype='<f4')


def write_wav(path: Path, samples: np.ndarray, sr: int = SR) -> None:
    """Write 32-bit float WAV, the internal audio format."""
    data = np.ascontiguousarray(samples, dtype='<f4')
    channels = 1 if data.ndim == 1 else data.shape[1]
    raw = data.tobytes()
    if 36 + len(raw) > 0xFFFFFFFF:
        raise JobFailed('too long for a WAV file (about 3 hours of stereo at most)')
    header = b'RIFF' + struct.pack('<I', 36 + len(raw)) + b'WAVE'
    header += b'fmt ' + struct.pack('<IHHIIHH', 16, 3, channels, sr, sr * channels * 4, channels * 4, 32)
    header += b'data' + struct.pack('<I', len(raw))
    tmp = path.with_name(f'.{path.name}.tmp')
    tmp.write_bytes(header + raw)
    tmp.replace(path)


def read_wav(path: Path, channels: int, sr: int = SR) -> np.ndarray:
    """A WAV written by write_wav, mapped from disk rather than read into memory; any other WAV is
    decoded by ffmpeg."""
    with path.open('rb') as f:
        header = f.read(44)
    ok = (
        len(header) == 44
        and header[:4] == b'RIFF'
        and header[36:40] == b'data'
        and struct.unpack('<HHI', header[20:28]) == (3, channels, sr)
    )
    if not ok:
        return decode(path, channels, sr)
    data = np.memmap(path, dtype='<f4', mode='r', offset=44)
    return data if channels == 1 else data[: len(data) // channels * channels].reshape(-1, channels)


def compute_peaks(mono: np.ndarray, sr: int = SR, rate: int = PEAKS_PER_SECOND) -> list[float]:
    block = sr // rate
    n = len(mono) // block * block
    peaks = np.abs(mono[:n]).reshape(-1, block).max(axis=1) if n else np.zeros(0)
    if len(mono) > n:
        peaks = np.append(peaks, np.abs(mono[n:]).max())
    return [round(float(p), 3) for p in np.minimum(peaks, 1.0)]


def write_peaks(path: Path, mono: np.ndarray, sr: int = SR) -> None:
    data = {'rate': PEAKS_PER_SECOND, 'peaks': compute_peaks(mono, sr)}
    tmp = path.with_name(f'.{path.name}.tmp')
    tmp.write_text(json.dumps(data, separators=(',', ':')))
    tmp.replace(path)


# Sync matching compares the first SYNC_WINDOW seconds of a take, looking SYNC_SEARCH either side.
SYNC_WINDOW = 60.0
SYNC_SEARCH = 0.5


def find_offset(
    capture: np.ndarray,
    ref: np.ndarray,
    sr: int,
    estimate: float,
    search: float = SYNC_SEARCH,
    window: float = SYNC_WINDOW,
) -> tuple[float, float]:
    """Find `lag` (seconds) so that ref[t + lag] matches capture[t], searching around `estimate`.

    Both are recordings of the same microphone, so even background noise lines up. Returns the lag and
    a confidence between 0 and 1 (normalised correlation at the best lag).
    """
    n = int(window * sr)
    cap = capture[:n].astype(np.float64)
    lo = max(0, int((estimate - search) * sr))
    seg = ref[lo : lo + len(cap) + int(2 * search * sr)].astype(np.float64)
    if len(cap) == 0 or len(seg) == 0:
        return estimate, 0.0
    size = 1 << int(np.ceil(np.log2(len(cap) + len(seg))))
    corr = np.fft.irfft(np.conj(np.fft.rfft(cap, size)) * np.fft.rfft(seg, size), size)
    # corr[k] = sum_t cap[t] * seg[t + k]; only k >= 0 (seg starts at or before the estimate's window).
    first = max(0, int((estimate - search) * sr) - lo)
    last = min(len(seg), int((estimate + search) * sr) - lo + 1)
    if last <= first:
        return estimate, 0.0
    scores = corr[first:last]
    k = first + int(np.argmax(scores))
    overlap = seg[k : k + len(cap)]
    energy = np.sqrt(np.dot(cap[: len(overlap)], cap[: len(overlap)]) * np.dot(overlap, overlap))
    confidence = float(corr[k] / energy) if energy > 0 else 0.0
    # A steady tone matches almost as well one period away: then the match can't be trusted.
    guard = int(0.005 * sr)
    others = np.concatenate([scores[: max(0, k - first - guard)], scores[k - first + guard + 1 :]])
    if len(others) and others.max() >= 0.9 * corr[k]:
        confidence = 0.0
    return (lo + k) / sr, max(0.0, min(1.0, confidence))


def align_filter(shift: float, height: int | None) -> str:
    """Video filter that makes output time 0 the moment `shift` seconds into the input (may be negative).

    Frames before it are dropped; if the video starts later, its first frame is repeated.
    """
    chain = [f'setpts=PTS-({shift:.6f})/TB', f'fps={PREVIEW_FPS}:start_time=0']
    if height:
        chain.append(f'scale=-2:{height}')
    return ','.join(chain)


def stream_start(info: dict[str, Any], kind: str) -> float | None:
    for s in info.get('streams', []):
        if s.get('codec_type') == kind:
            return float(s.get('start_time') or 0.0)
    return None


def camera_file(folder: Path, info: dict[str, Any] | None = None) -> Path | None:
    """The camera's file in a take's folder: the one conversion used, or else the first that isn't empty."""
    if info and info.get('cameraFile'):
        return folder / info['cameraFile']
    return next((p for p in sorted(folder.glob('original.*')) if p.stat().st_size > 0), None)


def convert_recording(project: Project, take_id: str, info: dict[str, Any], job: Job) -> dict[str, Any]:
    folder = project.take_dir(take_id)
    # Streamed recordings are raw samples; capture.wav is from before they were streamed.
    raw = folder / 'capture.f32'
    capture = decode_raw(raw, info.get('sampleRate', SR)) if raw.exists() else decode(folder / 'capture.wav')
    if len(capture) < SR // 10:
        raise JobFailed('the recording is empty')
    duration = len(capture) / SR
    write_wav(folder / 'audio.wav', capture)
    write_peaks(folder / 'peaks.json', capture)
    job.report(0.2)
    changes: dict[str, Any] = {'duration': duration}
    original = camera_file(folder)
    if not info.get('hasVideo') or original is None:
        # A recording cut short before any camera data arrived still keeps its sound.
        return {**changes, 'hasVideo': False}

    meta = probe(original)
    a0 = stream_start(meta, 'audio')
    v0 = stream_start(meta, 'video')
    if v0 is None:
        raise JobFailed('the recording has no video')
    # ffmpeg shifts every stream so the earliest one starts at 0; work in that shifted time.
    base = min(v0, a0) if a0 is not None else v0
    # Capture sample 0 happened at media time -mediaStart (the page measures this from its clocks).
    estimate = -float(info.get('mediaStart') or 0.0)
    shift, confidence, sync = estimate - base, 0.0, 'estimated'
    if a0 is not None:
        # find_offset only needs the camera's sound up to the end of the stretch it compares.
        ref = decode(original, limit=estimate - a0 + SYNC_WINDOW + 2 * SYNC_SEARCH + 1.0)
        lag, confidence = find_offset(capture, ref, SR, estimate - a0)
        if confidence >= MIN_SYNC_CONFIDENCE:
            shift, sync = (a0 - base) + lag, 'matched'
        else:
            log.warning(
                'take %s: camera audio did not match (%.2f), using the page clock', take_id, confidence
            )
    job.report(0.4)
    run(
        [
            'ffmpeg', '-v', 'error', '-y', '-i', str(original), '-an',
            '-vf', align_filter(shift, PREVIEW_HEIGHT), '-t', f'{duration:.3f}',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-g', str(PREVIEW_FPS),
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(folder / '.video.tmp.mp4'),
        ]
    )  # fmt: skip
    (folder / '.video.tmp.mp4').replace(folder / 'video.mp4')
    changes.update(
        videoShift=shift, videoSync=sync, videoSyncConfidence=round(confidence, 3), cameraFile=original.name
    )
    return changes


def convert_import(project: Project, take_id: str, info: dict[str, Any], job: Job) -> dict[str, Any]:
    folder = project.take_dir(take_id)
    original = project.imports_dir / info['original']
    meta = probe(original)
    stream = next((s for s in meta.get('streams', []) if s.get('codec_type') == 'audio'), None)
    if stream is None:
        raise JobFailed('the file has no audio')
    channels = 2 if int(stream.get('channels') or 1) > 1 else 1
    audio = decode(original, channels)
    if len(audio) == 0:
        raise JobFailed('the file is empty')
    job.report(0.5)
    write_wav(folder / 'audio.wav', audio)
    write_peaks(folder / 'peaks.json', audio if channels == 1 else audio.mean(axis=1))
    return {'duration': len(audio) / SR, 'channels': channels}


def convert_runner(store: Store):
    def convert(job: Job) -> None:
        project = store.project(job.project_id)
        info = project.take(job.target)
        if info['kind'] not in ('recording', 'import'):
            # A version has no files of its own; marking it as failed would only confuse.
            raise JobFailed(f'nothing to convert in a take of kind {info["kind"]!r}')
        try:
            if info['kind'] == 'recording':
                changes = convert_recording(project, job.target, info, job)
            else:
                changes = convert_import(project, job.target, info, job)
        except Exception as e:
            # Deleted meanwhile (an empty project that was left): there's nothing to report.
            if not project.take_dir(job.target).is_dir():
                raise JobCancelled from None
            error = str(e) if isinstance(e, JobFailed) else 'conversion failed'
            store.update_take(job.project_id, job.target, status='error', error=error)
            raise
        store.update_take(job.project_id, job.target, status='ready', error=None, **changes)

    return convert


def detect_clicks(capture: np.ndarray, sr: int, times: list[float], window: float = 0.4) -> dict[str, Any]:
    """Measure the delay from each played click (`times`, seconds into the capture) to where it was heard.

    The onset is the first sample after the click time whose level passes a threshold set from the
    loudest sample in the window and the background noise before the click.
    """
    delays = []
    for t in times:
        start = int(t * sr)
        seg = np.abs(capture[start : start + int(window * sr)])
        before = np.abs(capture[max(0, start - int(0.1 * sr)) : start])
        if len(seg) == 0:
            continue
        noise = float(np.median(before)) if len(before) else 0.0
        peak = float(seg.max())
        if peak < max(0.01, 10 * noise):
            continue
        threshold = max(0.3 * peak, 6 * noise)
        delays.append(int(np.argmax(seg >= threshold)) / sr)
    if not delays:
        return {'found': 0, 'clicks': len(times)}
    d = np.array(delays)
    keep = np.abs(d - np.median(d)) <= 0.003
    good = d[keep]
    return {
        'found': int(keep.sum()),
        'clicks': len(times),
        'latencyMs': round(float(good.mean()) * 1000, 2),
        'spreadMs': round(float(good.std()) * 1000, 2),
        'rangeMs': round(float(good.max() - good.min()) * 1000, 2),
    }
