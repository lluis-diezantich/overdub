import { snapToBeat } from './music.js'
import { timeToX } from './timeline.js'

export const MIN_LOOP = 0.25

// A loop from dragging on the ruler between two times, in either direction.
export function makeLoop(a, b, { snap, project }) {
  const place = (t) => Math.max(0, snap ? snapToBeat(t, project) : t)
  const start = place(Math.min(a, b))
  const end = Math.max(place(Math.max(a, b)), start + MIN_LOOP)
  return { start, end }
}

export function dragLoop(loop, mode, delta, { snap, project }) {
  const place = (t) => Math.max(0, snap ? snapToBeat(t, project) : t)
  if (mode === 'move') {
    const start = place(loop.start + delta)
    return { start, end: start + (loop.end - loop.start) }
  }
  if (mode === 'start') return { start: Math.min(place(loop.start + delta), loop.end - MIN_LOOP), end: loop.end }
  return { start: loop.start, end: Math.max(place(loop.end + delta), loop.start + MIN_LOOP) }
}

export function hitLoop(loop, x, view, edgePx = 6) {
  if (!loop) return null
  const x0 = timeToX(loop.start, view)
  const x1 = timeToX(loop.end, view)
  if (Math.abs(x - x0) <= edgePx) return 'start'
  if (Math.abs(x - x1) <= edgePx) return 'end'
  return x > x0 && x < x1 ? 'move' : null
}

// Playback is a list of segments, each playing timeline `from`..`to` starting at context time `at`.
// The timeline position at context time `t`:
export function positionAt(segments, t) {
  let seg = segments[0]
  for (const s of segments) if (s.at <= t) seg = s
  return Math.min(seg.to, seg.from + Math.max(0, t - seg.at))
}

// The segments playback starts with: straight on, or up to the loop's end when it starts before it.
export function firstSegment(from, at, loop) {
  return { at, from, to: loop && from < loop.end ? loop.end : Infinity }
}

export function nextSegment(last, loop) {
  return { at: last.at + (last.to - last.from), from: loop.start, to: loop.end }
}
