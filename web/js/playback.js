// Pure timing and layout maths for playback; times are seconds on the timeline unless noted.

export function clipLength(clip, duration) {
  if (clip.length != null) return clip.length
  return duration == null ? 0 : Math.max(0, duration - clip.offset)
}

export function clipEnd(clip, duration) {
  return clip.start + clipLength(clip, duration)
}

// How to play a clip when playback starts at `position`: wait `delay`, then play `length` seconds of the
// take from `offset`. Null if the clip is already over.
export function clipSchedule(clip, duration, position) {
  const end = clipEnd(clip, duration)
  if (position >= end) return null
  if (position <= clip.start) return { delay: clip.start - position, offset: clip.offset, length: end - clip.start }
  return { delay: 0, offset: clip.offset + (position - clip.start), length: end - position }
}

// Time inside the take (and its video) for a timeline position, or null outside the clip.
export function takeTimeAt(clip, duration, position) {
  if (position < clip.start || position >= clipEnd(clip, duration)) return null
  return clip.offset + (position - clip.start)
}

export function isAudible(track, tracks) {
  if (track.muted) return false
  return !tracks.some((t) => t.solo) || track.solo
}

// A take with audio and video of its own, ready to load (a version only borrows other takes').
export function hasOwnMedia(take) {
  return take.info?.status === 'ready' && take.info.kind !== 'version'
}

export function activeTake(track) {
  return track.takes.find((k) => k.id === track.activeTakeId) ?? null
}

// Which recording a piece's audio and video come from: the take's own, or one added to it later.
export function clipSource(take, clip) {
  return clip.take ?? take.id
}

export function sourceTake(track, take, clip) {
  return track.takes.find((k) => k.id === clipSource(take, clip)) ?? null
}

// The pieces of a track's active take that can be played: each with the take its media comes from.
export function pieces(track) {
  const take = activeTake(track)
  if (!take) return []
  const out = []
  for (const clip of take.clips) {
    const source = sourceTake(track, take, clip)
    if (source?.info?.status === 'ready') out.push({ clip, source, duration: source.info.duration })
  }
  return out
}

// What playback of a project sounds like, apart from the mix: changes when a take or a piece does.
export function heardKey(project) {
  return JSON.stringify(
    project.tracks.map((t) => pieces(t).map(({ clip, source }) => [source.id, clip.start, clip.offset, clip.length])),
  )
}

// Tracks shown in the video grid (and the export): audible tracks with a piece that has video.
export function gridTracks(tracks) {
  return tracks
    .filter((t) => isAudible(t, tracks) && pieces(t).some((p) => p.source.info.hasVideo))
    .sort((a, b) => a.gridSlot - b.gridSlot)
}

export function gridLayout(count) {
  if (count <= 1) return { cols: 1, rows: 1 }
  if (count === 2) return { cols: 2, rows: 1 }
  if (count <= 4) return { cols: 2, rows: 2 }
  if (count <= 6) return { cols: 3, rows: 2 }
  return { cols: 4, rows: 2 }
}

export function projectLength(project) {
  let end = 0
  for (const track of project.tracks) {
    for (const { clip, duration } of pieces(track)) end = Math.max(end, clipEnd(clip, duration))
  }
  return end
}

const SEEK_ABOVE = 0.08
const MAX_RATE_CHANGE = 0.05

// How to bring a video back in step with the audio, given how far ahead (positive) it is.
export function videoCorrection(drift) {
  if (Math.abs(drift) > SEEK_ABOVE) return { seek: true, rate: 1 }
  const rate = 1 - Math.max(-MAX_RATE_CHANGE, Math.min(MAX_RATE_CHANGE, drift * 2))
  return { seek: false, rate: Math.abs(drift) < 0.005 ? 1 : rate }
}
