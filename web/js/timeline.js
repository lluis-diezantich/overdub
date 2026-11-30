import { secondsPerBeat, snapToBeat } from './music.js'
import { clipEnd } from './playback.js'

export const MIN_PX_PER_SEC = 4
export const MAX_PX_PER_SEC = 800
export const MIN_CLIP = 0.05

// The visible part of the timeline: `left` is the time at the left edge, `pxPerSec` the zoom.
export function timeToX(t, view) {
  return (t - view.left) * view.pxPerSec
}

export function xToTime(x, view) {
  return view.left + x / view.pxPerSec
}

// Zoom by `factor` keeping the time under `anchorX` where it is.
export function zoomAt(view, factor, anchorX) {
  const pxPerSec = Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, view.pxPerSec * factor))
  const anchor = xToTime(anchorX, view)
  return { pxPerSec, left: Math.max(0, anchor - anchorX / pxPerSec) }
}

export function scrollBy(view, dx) {
  return { ...view, left: Math.max(0, view.left + dx / view.pxPerSec) }
}

// Bar lines with numbers, plus beat lines when there is room for them.
export function rulerTicks(view, width, project) {
  const beat = secondsPerBeat(project.tempo, project.timeSignature[1])
  const beatsPerBar = project.timeSignature[0]
  const bar = beat * beatsPerBar
  const showBeats = beat * view.pxPerSec >= 12
  let barStep = 1
  while (bar * barStep * view.pxPerSec < 40) barStep *= 2
  const end = xToTime(width, view)
  const ticks = []
  const step = showBeats ? beat : bar * barStep
  for (let i = Math.floor(view.left / step); i * step <= end; i++) {
    const time = i * step
    const beatIndex = showBeats ? i : i * beatsPerBar * barStep
    const isBar = beatIndex % beatsPerBar === 0
    const barNumber = Math.round(beatIndex / beatsPerBar)
    ticks.push({
      time,
      kind: isBar ? 'bar' : 'beat',
      label: isBar && barNumber % barStep === 0 ? String(barNumber + 1) : null,
    })
  }
  return ticks
}

// The clip after dragging by `delta` seconds: moving it, or trimming its start or end.
// Snapping puts the moved or trimmed edge on the nearest beat.
export function dragClip(clip, duration, mode, delta, options) {
  const out = dragged(clip, duration, mode, delta, options)
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, typeof v === 'number' ? round(v) : v]))
}

// Microsecond precision is far finer than a sample and keeps saved times readable.
const round = (t) => Math.round(t * 1e6) / 1e6

function dragged(clip, duration, mode, delta, { snap, project }) {
  const end = clipEnd(clip, duration)
  const place = (t) => (snap ? snapToBeat(t, project) : t)
  if (mode === 'move') {
    return { ...clip, start: Math.max(0, place(clip.start + delta)) }
  }
  if (mode === 'trimStart') {
    const earliest = Math.max(0, clip.start - clip.offset)
    const start = Math.min(end - MIN_CLIP, Math.max(earliest, place(clip.start + delta)))
    return { ...clip, start, offset: clip.offset + (start - clip.start), length: end - start }
  }
  const latest = duration == null ? Infinity : clip.start + (duration - clip.offset)
  const newEnd = Math.max(clip.start + MIN_CLIP, Math.min(latest, place(end + delta)))
  return { ...clip, length: newEnd - clip.start }
}

// What is under the pointer in a clip: an edge to trim (within `edgePx`) or the body to move.
export function hitClip(clip, duration, x, view, edgePx = 6) {
  const x0 = timeToX(clip.start, view)
  const x1 = timeToX(clipEnd(clip, duration), view)
  if (x < x0 - edgePx || x > x1 + edgePx) return null
  if (x1 - x0 > edgePx * 3) {
    if (Math.abs(x - x0) <= edgePx) return 'trimStart'
    if (Math.abs(x - x1) <= edgePx) return 'trimEnd'
  }
  return x >= x0 && x <= x1 ? 'move' : null
}

// Loudest peak between two times in the take, from peaks sampled `rate` times a second.
export function peakBetween(peaks, rate, t0, t1) {
  const i0 = Math.max(0, Math.floor(t0 * rate))
  const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.ceil(t1 * rate)))
  let max = 0
  for (let i = i0; i < i1; i++) if (peaks[i] > max) max = peaks[i]
  return max
}
