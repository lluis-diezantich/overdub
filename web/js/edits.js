import { clipEnd, clipLength } from './playback.js'
import { MIN_CLIP } from './timeline.js'

const EPS = 1e-6
const round = (t) => Math.round(t * 1e6) / 1e6

export function sortClips(clips) {
  return [...clips].sort((a, b) => a.start - b.start)
}

// The piece of a take under timeline time `t`, or -1.
export function clipIndexAt(clips, duration, t) {
  return clips.findIndex((c) => t >= c.start && t < clipEnd(c, duration))
}

// Cut a piece in two at timeline time `t`. Returns null if `t` is too close to an edge.
export function splitClip(clips, index, t, duration) {
  const clip = clips[index]
  const end = clipEnd(clip, duration)
  if (t <= clip.start + MIN_CLIP || t >= end - MIN_CLIP) return null
  const left = { start: clip.start, offset: clip.offset, length: round(t - clip.start) }
  const right = {
    start: round(t),
    offset: round(clip.offset + (t - clip.start)),
    length: clip.length == null ? null : round(end - t),
  }
  return sortClips([...clips.slice(0, index), left, right, ...clips.slice(index + 1)])
}

export function removeClip(clips, index) {
  return clips.filter((_, i) => i !== index)
}

// The piece that comes next in the original recording, which joining would merge with.
export function nextInTake(clips, index) {
  const clip = clips[index]
  let best = -1
  clips.forEach((c, i) => {
    if (i !== index && c.offset > clip.offset + EPS && (best < 0 || c.offset < clips[best].offset)) best = i
  })
  return best
}

// Merge a piece with the next one in the recording: one piece from the start of the first to the end of
// the second, at the first one's position. Anything cut out between them comes back.
export function joinNext(clips, index, duration) {
  const next = nextInTake(clips, index)
  if (next < 0) return null
  const a = clips[index]
  const b = clips[next]
  const end = b.offset + clipLength(b, duration)
  const joined = { start: a.start, offset: a.offset, length: b.length == null ? null : round(end - a.offset) }
  return sortClips([...clips.filter((_, i) => i !== index && i !== next), joined])
}

// Back to the take as it was recorded or imported.
export function restoreWhole(clips, placement) {
  if (placement) return [{ ...placement }]
  const first = sortClips(clips)[0]
  const zero = first.start - first.offset
  return [
    zero >= 0 ? { start: round(zero), offset: 0, length: null } : { start: 0, offset: round(-zero), length: null },
  ]
}

// The part of a clip that falls between timeline times `from` and `to`, to play `delay` seconds after
// `from`: or null if none of it does.
export function clipWindow(clip, duration, from, to) {
  const start = Math.max(clip.start, from)
  const end = Math.min(clipEnd(clip, duration), to)
  if (end - start <= EPS) return null
  return { delay: start - from, offset: clip.offset + (start - clip.start), length: end - start }
}

// Short fades at both ends of every piece so cuts don't click; shorter for very short pieces.
export const FADE = 0.005

export function fadeLength(length) {
  return Math.min(FADE, length / 2)
}
