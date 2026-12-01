// Bookkeeping for a track's takes, on the editable project data. Every recording is kept as a take of
// its own; one added to the track's take later only lives on as pieces of that take (D27).

// The takes that aren't only there as a source of pieces for another take.
export function versions(track) {
  const used = new Set(track.takes.flatMap((k) => k.clips.map((c) => c.take).filter(Boolean)))
  return track.takes.filter((k) => !used.has(k.id))
}

export function usedBy(track, takeId) {
  return track.takes.some((k) => k.id !== takeId && k.clips.some((c) => c.take === takeId))
}

// Recordings among `ids` that no piece uses any more go, rather than turning up as takes; and so on for
// the recordings those borrowed from.
export function dropUnused(track, ids) {
  let check = ids
  while (check.size) {
    const gone = track.takes.filter((k) => check.has(k.id) && !usedBy(track, k.id))
    track.takes = track.takes.filter((k) => !gone.includes(k))
    check = new Set(gone.flatMap((k) => [...sourcesOf(k)]))
  }
}

export function sourcesOf(take) {
  return new Set(take.clips.map((c) => c.take).filter(Boolean))
}

// Delete one of the track's takes, with the recordings only it uses.
// The one shown next is its neighbour among the versions.
export function dropTake(track, takeId) {
  const take = track.takes.find((k) => k.id === takeId)
  if (!take) return
  const index = versions(track).indexOf(take)
  track.takes = track.takes.filter((k) => k !== take)
  dropUnused(track, sourcesOf(take))
  const left = versions(track)
  if (track.activeTakeId === takeId)
    track.activeTakeId = left[Math.min(Math.max(index, 0), left.length - 1)]?.id ?? null
}

// Remove one piece; the take goes when its last piece does.
export function dropPiece(track, takeId, pieceId) {
  const take = track.takes.find((k) => k.id === takeId)
  if (!take) return
  const before = sourcesOf(take)
  const left = take.clips.filter((c) => c.id !== pieceId)
  if (!left.length) return dropTake(track, takeId)
  take.clips = left
  dropUnused(track, before)
}
