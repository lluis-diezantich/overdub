import { clipEnd, clipLength } from './playback.js'
import { MIN_CLIP } from './timeline.js'

const EPS = 1e-6
const round = (t) => Math.round(t * 1e6) / 1e6

// `duration` is the length of the take a piece comes from: a number, or a function of the piece when the
// pieces come from different takes (around a punch-in).
const lengthOf = (duration, clip) => (typeof duration === 'function' ? duration(clip) : duration)
const sameSource = (a, b) => (a.take ?? null) === (b.take ?? null)
const withSource = (clip, fields) => (clip.take ? { ...fields, take: clip.take } : fields)

export function sortClips(clips) {
  return [...clips].sort((a, b) => a.start - b.start)
}

// The piece of a take under timeline time `t`, or -1.
export function clipIndexAt(clips, duration, t) {
  return clips.findIndex((c) => t >= c.start && t < clipEnd(c, lengthOf(duration, c)))
}

// Cut a piece in two at timeline time `t`. Returns null if `t` is too close to an edge.
export function splitClip(clips, index, t, duration) {
  const clip = clips[index]
  const end = clipEnd(clip, lengthOf(duration, clip))
  if (t <= clip.start + MIN_CLIP || t >= end - MIN_CLIP) return null
  const left = withSource(clip, { start: clip.start, offset: clip.offset, length: round(t - clip.start) })
  const right = withSource(clip, {
    start: round(t),
    offset: round(clip.offset + (t - clip.start)),
    length: clip.length == null ? null : round(end - t),
  })
  return sortClips([...clips.slice(0, index), left, right, ...clips.slice(index + 1)])
}

export function removeClip(clips, index) {
  return clips.filter((_, i) => i !== index)
}

// The piece that comes next in the same recording, which joining would merge with.
export function nextInTake(clips, index) {
  const clip = clips[index]
  let best = -1
  clips.forEach((c, i) => {
    if (i === index || !sameSource(c, clip) || c.offset <= clip.offset + EPS) return
    if (best < 0 || c.offset < clips[best].offset) best = i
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
  const end = b.offset + clipLength(b, lengthOf(duration, b))
  const joined = withSource(a, {
    start: a.start,
    offset: a.offset,
    length: b.length == null ? null : round(end - a.offset),
  })
  return sortClips([...clips.filter((_, i) => i !== index && i !== next), joined])
}

// Back to the take as it was recorded or imported.
export function restoreWhole(clips, placement) {
  if (placement) return [{ ...placement }]
  const own = sortClips(clips.filter((c) => !c.take))
  const first = own[0] ?? sortClips(clips)[0]
  const zero = first.start - first.offset
  return [
    zero >= 0 ? { start: round(zero), offset: 0, length: null } : { start: 0, offset: round(-zero), length: null },
  ]
}

// The pieces of `clips` with the stretch from `from` to `to` cut out, for a punch-in.
export function cutOut(clips, duration, from, to) {
  const out = []
  for (const clip of clips) {
    const end = clipEnd(clip, lengthOf(duration, clip))
    if (clip.start < from) {
      const keep = Math.min(end, from) - clip.start
      if (keep > MIN_CLIP) out.push(withSource(clip, { start: clip.start, offset: clip.offset, length: round(keep) }))
    }
    if (end > to) {
      const start = Math.max(clip.start, to)
      const piece = withSource(clip, {
        start: round(start),
        offset: round(clip.offset + (start - clip.start)),
        length: clip.length == null ? null : round(end - start),
      })
      if (end - start > MIN_CLIP) out.push(piece)
    }
  }
  return sortClips(out)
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
