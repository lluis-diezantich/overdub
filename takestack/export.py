from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import shutil
import subprocess
import tempfile
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from .jobs import Job, JobCancelled, JobFailed, check_cancelled
from .media import PREVIEW_FPS, SR, align_filter, camera_file, read_wav, run, write_wav
from .store import Project, Store, clip_end

log = logging.getLogger(__name__)

WIDTH, HEIGHT = 1920, 1080
BORDER = 6
BORDER_COLOR = '0x14161a'
LABEL_MARGIN = 16


@dataclass
class Part:
    track_id: str
    name: str
    volume: float
    grid_slot: int
    folder: Path
    info: dict[str, Any]
    clip: dict[str, Any]

    @property
    def start(self) -> float:
        return self.clip['start']

    @property
    def length(self) -> float:
        return clip_end(self.clip, self.info['duration']) - self.start


def within(parts: list[Part], start: float, end: float) -> list[Part]:
    """The parts cut to the stretch from `start` to `end`, moved so that `start` is time 0."""
    out = []
    for p in parts:
        s, e = max(p.start, start), min(p.start + p.length, end)
        if e - s < 0.01:
            continue
        clip = {
            **p.clip,
            'start': round(s - start, 6),
            'offset': round(p.clip['offset'] + (s - p.start), 6),
            'length': round(e - s, 6),
        }
        out.append(Part(p.track_id, p.name, p.volume, p.grid_slot, p.folder, p.info, clip))
    return out


def audible(track: dict[str, Any], tracks: list[dict[str, Any]]) -> bool:
    if track['muted']:
        return False
    return track['solo'] or not any(t['solo'] for t in tracks)


def plan(project: Project) -> list[Part]:
    """The clips that make up the export: the active take of every audible track, as on the timeline.

    Pieces borrowed from another take (around a punch-in) come from that take's files.
    """
    data = project.read()
    parts = []
    for track in data['tracks']:
        if not audible(track, data['tracks']):
            continue
        for clip, source, info in project.pieces(track):
            if info.get('status') in ('uploading', 'processing'):
                raise JobFailed(f'"{track["name"]}" is still being converted; export again when it is ready')
            if info.get('status') != 'ready':
                continue
            parts.append(
                Part(
                    track['id'], track['name'], track['volume'], track['gridSlot'],
                    project.take_dir(source), info, clip,
                )
            )  # fmt: skip
    return [p for p in parts if p.length > 0]


FADE = 0.005


def mix(parts: list[Part], sr: int = SR, length: float | None = None) -> np.ndarray:
    """Stereo mix of the parts at their timeline positions and volumes; mono takes go to both sides.

    Each part fades in and out over 5 ms, as in the browser, so cuts don't click. Without `length`, the
    mix ends where the last part does.
    """
    if length is None:
        length = max((p.start + p.length for p in parts), default=0.0)
    out = np.zeros((math.ceil(length * sr), 2), dtype=np.float32)
    for part in parts:
        audio = read_wav(part.folder / 'audio.wav', part.info.get('channels', 1), sr)
        first = round(part.clip['offset'] * sr)
        src = np.asarray(audio[first : first + round(part.length * sr)], dtype=np.float32) * part.volume
        # Like the browser, a mono take plays at full level on both sides (ffmpeg's own upmix is 3 dB lower).
        if src.ndim == 1:
            src = np.repeat(src[:, None], 2, axis=1)
        fade = min(round(FADE * sr), len(src) // 2)
        if fade:
            ramp = np.linspace(0, 1, fade, endpoint=False, dtype=np.float32)[:, None]
            src[:fade] *= ramp
            src[len(src) - fade :] *= ramp[::-1]
        dst = round(part.start * sr)
        src = src[: len(out) - dst]
        out[dst : dst + len(src)] += src
    return out


def grid_layout(count: int) -> tuple[int, int]:
    """Columns and rows, the same as the page's preview grid."""
    if count <= 1:
        return 1, 1
    if count == 2:
        return 2, 1
    if count <= 4:
        return 2, 2
    if count <= 6:
        return 3, 2
    return 4, 2


@dataclass
class Tile:
    track_id: str
    parts: list[Part]


def video_tiles(parts: list[Part]) -> list[Tile]:
    """One tile per track with video, in grid order, holding that track's pieces in time order."""
    tiles: dict[str, Tile] = {}
    for part in parts:
        if part.info.get('hasVideo'):
            tiles.setdefault(part.track_id, Tile(part.track_id, [])).parts.append(part)
    for tile in tiles.values():
        tile.parts.sort(key=lambda p: p.start)
    return sorted(tiles.values(), key=lambda t: t.parts[0].grid_slot)


def segment_filter(part: Part, size: tuple[int, int], lead: float, shift_to_start: bool) -> str:
    """One piece of a tile: its stretch of the recording, cropped to fill, holding its first frame for
    `lead` seconds before and its last frame from then on (the next piece is laid over it), dimmed while
    holding. Holding for ever also covers a piece too short to have a frame of its own, and a camera
    file that ends early."""
    w, h = size
    start, end, offset = part.start, part.start + part.length, part.clip['offset']
    chain = [
        align_filter(part.info.get('videoShift', 0.0), None),
        f'trim=start={offset:.6f}:end={offset + part.length:.6f}',
        'setpts=PTS-STARTPTS',
        f'scale={w}:{h}:force_original_aspect_ratio=increase',
        f'crop={w}:{h}',
        'setsar=1',
        f'tpad=start_duration={lead:.6f}:start_mode=clone:stop=-1:stop_mode=clone',
    ]
    if shift_to_start:
        chain.append(f'setpts=PTS+{start:.6f}/TB')
    chain.append(f"colorchannelmixer=rr=0.25:gg=0.25:bb=0.25:enable='lt(t,{start:.6f})+gte(t,{end:.6f})'")
    return ','.join(chain)


def video_command(
    tiles: list[Tile], length: float, audio: Path, out: Path, labels: dict[str, Path]
) -> list[str]:
    """ffmpeg command for the grid video: every tile cropped to fill, dimmed outside its pieces.

    Each piece of a split take is a separate input of the same recording, laid over the tile from its
    start time, so a later piece covers the held last frame of the one before.
    """
    cols, rows = grid_layout(len(tiles))
    tile_w, tile_h = WIDTH // cols, HEIGHT // rows
    # Several tiles are always separated by a thin border; a single tile fills the frame.
    border = len(tiles) > 1
    pad = BORDER if border else 0
    size = ((tile_w - 2 * pad) // 2 * 2, (tile_h - 2 * pad) // 2 * 2)
    inputs: list[str] = []
    filters = [
        f'color=c={BORDER_COLOR if border else "black"}:s={WIDTH}x{HEIGHT}:r={PREVIEW_FPS}:d={length:.3f}[bg]'
    ]
    last = 'bg'
    n = 0
    for i, tile in enumerate(tiles):
        x, y = (i % cols) * tile_w + pad, (i // cols) * tile_h + pad
        for j, part in enumerate(tile.parts):
            camera = camera_file(part.folder, part.info)
            if camera is None or not camera.is_file():
                raise JobFailed(f'the camera file of "{part.name}" is missing')
            inputs += ['-i', str(camera)]
            lead = part.start if j == 0 else 0.0
            filters.append(f'[{n}:v]{segment_filter(part, size, lead, j > 0)}[s{n}]')
            filters.append(f'[{last}][s{n}]overlay=x={x}:y={y}:eof_action=pass[o{n}]')
            last = f'o{n}'
            n += 1
    for j, tile in enumerate(t for t in tiles if t.track_id in labels):
        index = tiles.index(tile)
        inputs += ['-i', str(labels[tile.track_id])]
        x = (index % cols) * tile_w + pad + LABEL_MARGIN
        y = (index // cols) * tile_h + tile_h - pad - LABEL_MARGIN
        filters.append(f'[{last}][{n + j}:v]overlay=x={x}:y={y}-h[l{j}]')
        last = f'l{j}'
    audio_index = n + sum(1 for t in tiles if t.track_id in labels)
    inputs += ['-i', str(audio)]
    return [
        'ffmpeg', '-v', 'error', '-y', *inputs,
        '-filter_complex', ';'.join(filters),
        '-map', f'[{last}]', '-map', f'{audio_index}:a',
        '-t', f'{length:.3f}', '-r', str(PREVIEW_FPS),
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart',
        '-progress', 'pipe:1', '-nostats', str(out),
    ]  # fmt: skip


def run_with_progress(cmd: list[str], length: float, job: Job, done: float, todo: float) -> None:
    # Errors go to a file: a pipe that's only read at the end can fill up and stop ffmpeg.
    with tempfile.TemporaryFile('w+') as errors:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errors, text=True)
        assert proc.stdout is not None
        for line in proc.stdout:
            if job.cancelled:
                proc.kill()
                proc.wait()
                raise JobCancelled
            if line.startswith('out_time_us=') and line.strip() != 'out_time_us=N/A' and length > 0:
                seconds = int(line.split('=', 1)[1]) / 1e6
                job.report(done + todo * min(1.0, seconds / length))
        proc.wait()
        errors.seek(0)
        err = errors.read()
    if proc.returncode != 0:
        log.error('export failed: %s\n%s', ' '.join(cmd), err[-3000:])
        raise JobFailed('the video could not be made (see the server log)')


def safe_name(text: str, limit: int) -> str:
    return ' '.join(re.sub(r'[^\w\- ]+', ' ', text).split())[:limit].strip()


def file_name(project_name: str, ext: str, now: datetime | None = None, track: str | None = None) -> str:
    stem = safe_name(project_name, 60) or 'export'
    when = (now or datetime.now()).strftime('%Y-%m-%d %H-%M')
    suffix = f' - {safe_name(track, 40) or "track"}' if track is not None else ''
    return f'{stem} {when}{suffix}.{ext}'


def unique(name: str, taken: set[str]) -> str:
    """`name`, or with " 2", " 3"… before its extension if it's already in `taken` (which it's added to)."""
    stem, ext = name.rsplit('.', 1)
    out, n = name, 1
    while out in taken:
        n += 1
        out = f'{stem} {n}.{ext}'
    taken.add(out)
    return out


@contextmanager
def dropped_if_cancelled(project: Project, files: list[dict[str, str]]) -> Iterator[None]:
    """A cancelled export of separate tracks leaves none of the files it had made."""
    try:
        yield
    except JobCancelled:
        for f in files:
            (project.exports_dir / f['file']).unlink(missing_ok=True)
        raise


def existing(project: Project) -> set[str]:
    """Names of the exports already made, which a new one mustn't replace."""
    folder = project.exports_dir
    return {f.name for f in folder.iterdir()} if folder.is_dir() else set()


def export_runner(store: Store):
    def export(job: Job) -> dict[str, Any]:
        project = store.project(job.project_id)
        labels_dir = Path(job.params['labelsDir']) if job.params.get('labelsDir') else None
        try:
            return run_export(project, job, labels_dir)
        finally:
            if labels_dir:
                shutil.rmtree(labels_dir, ignore_errors=True)

    return export


def run_export(project: Project, job: Job, labels_dir: Path | None) -> dict[str, Any]:
    parts = plan(project)
    span = job.params.get('range')
    if span:
        parts = within(parts, span['start'], span['end'])
    if not parts:
        where = 'the loop is empty' if span else 'every track is empty or muted'
        raise JobFailed(f'there is nothing to export: {where}')
    audio = mix(parts, length=span['end'] - span['start'] if span else None)
    check_cancelled(job)
    peak = float(np.abs(audio).max()) if len(audio) else 0.0
    length = len(audio) / SR
    job.report(0.1)
    fmt = job.params['format']
    if job.params.get('separate'):
        if fmt == 'video':
            return export_tracks(project, job, parts, length, labels_dir)
        return export_audio_tracks(project, job, parts, length)
    name = unique(file_name(project.read()['name'], 'mp4' if fmt == 'video' else 'wav'), existing(project))
    out = project.exports_dir / name
    project.exports_dir.mkdir(exist_ok=True)
    tmp = project.exports_dir / f'.{name}.tmp.{"mp4" if fmt == "video" else "wav"}'
    try:
        if fmt == 'audio':
            write_wav(tmp, audio)
        else:
            tiles = video_tiles(parts)
            if not tiles:
                raise JobFailed('none of the audible tracks has video; export audio only instead')
            mix_file = project.exports_dir / '.mix.wav'
            write_wav(mix_file, audio)
            labels = {}
            if labels_dir:
                labels = {t.track_id: labels_dir / f'{t.track_id}.png' for t in tiles}
                labels = {k: v for k, v in labels.items() if v.is_file()}
            try:
                cmd = video_command(tiles, length, mix_file, tmp, labels)
                run_with_progress(cmd, length, job, 0.1, 0.9)
            finally:
                mix_file.unlink(missing_ok=True)
        tmp.replace(out)
    finally:
        tmp.unlink(missing_ok=True)
    return {
        'file': name,
        'url': f'/api/projects/{project.id}/exports/{name}',
        'length': round(length, 3),
        'clipped': peak > 1.0,
    }


def export_tracks(
    project: Project, job: Job, parts: list[Part], length: float, labels_dir: Path | None
) -> dict[str, Any]:
    """One full-frame video per track with video, each with only that track's audio. Every file is as long
    as the whole project, so they line up when put side by side in a video editor."""
    tiles = video_tiles(parts)
    if not tiles:
        raise JobFailed('none of the audible tracks has video; export audio only instead')
    now = datetime.now()
    project_name = project.read()['name']
    files: list[dict[str, str]] = []
    taken = existing(project)
    with dropped_if_cancelled(project, files):
        for i, tile in enumerate(tiles):
            check_cancelled(job)
            own = [p for p in parts if p.track_id == tile.track_id]
            name = unique(file_name(project_name, 'mp4', now, own[0].name), taken)
            tmp = project.exports_dir / f'.{name}.tmp.mp4'
            audio_file = project.exports_dir / f'.track-{tile.track_id}.wav'
            label = labels_dir / f'{tile.track_id}.png' if labels_dir else None
            labels = {tile.track_id: label} if label and label.is_file() else {}
            try:
                write_wav(audio_file, mix(own, length=length))
                cmd = video_command([tile], length, audio_file, tmp, labels)
                run_with_progress(cmd, length, job, 0.1 + 0.9 * i / len(tiles), 0.9 / len(tiles))
                tmp.replace(project.exports_dir / name)
            finally:
                tmp.unlink(missing_ok=True)
                audio_file.unlink(missing_ok=True)
            files.append({'file': name, 'url': f'/api/projects/{project.id}/exports/{name}'})
    return {'files': files, 'length': round(length, 3)}


def export_audio_tracks(project: Project, job: Job, parts: list[Part], length: float) -> dict[str, Any]:
    """One WAV per audible track, each with only that track's sound and as long as the whole project."""
    now = datetime.now()
    project_name = project.read()['name']
    track_ids = list(dict.fromkeys(p.track_id for p in parts))
    files: list[dict[str, str]] = []
    taken = existing(project)
    clipped = False
    with dropped_if_cancelled(project, files):
        for i, track_id in enumerate(track_ids):
            check_cancelled(job)
            own = [p for p in parts if p.track_id == track_id]
            audio = mix(own, length=length)
            clipped = clipped or bool(len(audio) and np.abs(audio).max() > 1.0)
            name = unique(file_name(project_name, 'wav', now, own[0].name), taken)
            tmp = project.exports_dir / f'.{name}.tmp.wav'
            try:
                write_wav(tmp, audio)
                tmp.replace(project.exports_dir / name)
            finally:
                tmp.unlink(missing_ok=True)
            files.append({'file': name, 'url': f'/api/projects/{project.id}/exports/{name}'})
            job.report(0.1 + 0.9 * (i + 1) / len(track_ids))
    return {'files': files, 'length': round(length, 3), 'clipped': clipped}


THUMB_WIDTH, THUMB_HEIGHT = 480, 270


def thumbnail(project: Project) -> Path | None:
    """A still of the project's video grid, for the projects page: one picture from each track's first
    piece with video, laid out as in the export. It's made when those pictures change and then kept.
    None if no track has video yet."""
    data = project.read()
    shots: list[tuple[Path, float]] = []
    for track in sorted(data['tracks'], key=lambda t: t['gridSlot']):
        for c, source, info in sorted(project.pieces(track), key=lambda p: p[0]['start']):
            video = project.take_dir(source) / 'video.mp4'
            if info.get('status') == 'ready' and info.get('hasVideo') and video.is_file():
                length = (clip_end(c, info.get('duration')) or c['start'] + 2.0) - c['start']
                shots.append((video, c['offset'] + min(1.0, length / 2)))
                break
    if not shots:
        return None
    key = hashlib.sha1(json.dumps([[str(p), round(t, 3)] for p, t in shots]).encode()).hexdigest()[:12]
    path = project.dir / f'thumbnail-{key}.jpg'
    with THUMB_LOCK:
        if not path.is_file():
            try:
                make_thumbnail(shots, path)
            except JobFailed:
                return None
    for old in project.dir.glob('thumbnail-*.jpg'):
        if old != path:
            old.unlink(missing_ok=True)
    return path


# Two tabs asking at once make the picture once.
THUMB_LOCK = threading.Lock()


def make_thumbnail(shots: list[tuple[Path, float]], path: Path) -> None:
    cols, rows = grid_layout(len(shots))
    w, h = THUMB_WIDTH // cols // 2 * 2, THUMB_HEIGHT // rows // 2 * 2
    inputs: list[str] = []
    filters = [f'color=c={BORDER_COLOR}:s={THUMB_WIDTH}x{THUMB_HEIGHT}:d=1[bg]']
    last = 'bg'
    for i, (video, t) in enumerate(shots):
        inputs += ['-ss', f'{t:.3f}', '-i', str(video)]
        scale = f'scale={w - 2}:{h - 2}:force_original_aspect_ratio=increase,crop={w - 2}:{h - 2},setsar=1'
        filters.append(f'[{i}:v]trim=end_frame=1,{scale}[t{i}]')
        filters.append(f'[{last}][t{i}]overlay=x={(i % cols) * w + 1}:y={(i // cols) * h + 1}[o{i}]')
        last = f'o{i}'
    tmp = path.with_name(f'.{path.name}.tmp.jpg')
    try:
        run(['ffmpeg', '-v', 'error', '-y', *inputs, '-filter_complex', ';'.join(filters),
             '-map', f'[{last}]', '-frames:v', '1', '-q:v', '4', str(tmp)])  # fmt: skip
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)
