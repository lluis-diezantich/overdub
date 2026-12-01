import { api } from '../../api.js'
import { toast } from '../../dom.js'
import { clipIndexAt, joinNext, nextInTake, removeClip, restoreWhole, sortClips, splitClip } from '../../edits.js'
import { showMenu } from '../../menu.js'
import { snapToBeat } from '../../music.js'
import { activeTake, clipEnd, sourceTake } from '../../playback.js'
import { newId } from '../../ids.js'
import { dropPiece, dropTake, dropUnused, placePiece, sourcesOf } from '../../takes.js'

const samePlace = (a, b) => a.start === b.start && a.offset === b.offset && a.length === b.length

// How long the recording each piece of a take comes from is.
const durationIn = (track, take) => (c) => sourceTake(track, take, c)?.info?.duration ?? null

// Splitting, deleting, moving and joining pieces, and deleting takes and tracks. Edits queue up behind
// any save in progress, so the pieces to change are found (by id) when the edit runs, not when asked.
export function editing(ctx) {
  const { state, edit } = ctx

  function editClips(trackId, takeId, change) {
    return edit((d) => {
      const track = d.tracks.find((t) => t.id === trackId)
      const take = track?.takes.find((k) => k.id === takeId)
      if (!take) return
      const before = sourcesOf(take)
      take.clips = sortClips(change(take.clips))
      dropUnused(track, before)
    })
  }

  // T: split every selected track at the playhead.
  function splitAtPlayhead() {
    const at = ctx.player.heardPosition()
    const splittable = (track) => {
      const take = activeTake(track)
      const duration = take && durationIn(track, take)
      const index = take ? clipIndexAt(take.clips, duration, at) : -1
      return index >= 0 && duration(take.clips[index]) != null
    }
    const ids = [...ctx.selectedTracks].filter((id) => splittable(state.data.tracks.find((t) => t.id === id) ?? {}))
    if (!ids.length) return toast('Put the playhead over a take on a selected track to split it.')
    edit((d) => {
      for (const id of ids) {
        const track = state.data.tracks.find((t) => t.id === id)
        const take = d.tracks.find((t) => t.id === id)?.takes.find((k) => k.id === track?.activeTakeId)
        if (!take) continue
        const duration = durationIn(track, activeTake(track))
        take.clips = splitClip(take.clips, clipIndexAt(take.clips, duration, at), at, duration) ?? take.clips
      }
    })
  }

  // Delete: remove every selected piece.
  function deletePicked() {
    const picks = ctx.timeline.livePicks()
    if (!picks.length) return toast('Click a piece of a take first (Shift+click for more), then press Delete.')
    ctx.timeline.picks = []
    edit((d) => {
      for (const { trackId, takeId, clip } of picks) {
        const track = d.tracks.find((t) => t.id === trackId)
        if (track) dropPiece(track, takeId, clip.id)
      }
    })
  }

  // A piece as it can be put somewhere else: its recording and where in it it starts and ends.
  function portable(trackId, clip) {
    const track = state.data.tracks.find((t) => t.id === trackId)
    const take = track && activeTake(track)
    const source = take && sourceTake(track, take, clip)
    return source && { fromTrackId: trackId, source, clip: { ...clip } }
  }

  // Put copies of pieces at new places, on any track: [{ fromTrackId, source, clip, toTrackId, start }].
  // On another track a piece needs its recording there too, which the server copies first. With `move`,
  // the originals go. One undo step. Resolves to the new pieces, for selecting them.
  async function placePieces(items, { move = false } = {}) {
    if (!items.length) return []
    if (items.some((it) => it.source.info?.status !== 'ready'))
      return (toast('Wait until the take has finished converting.', 'error'), [])
    const sourceOn = new Map()
    try {
      for (const it of items) {
        const key = `${it.source.id} ${it.toTrackId}`
        const there = state.data.tracks.find((t) => t.id === it.toTrackId)?.takes.some((k) => k.id === it.source.id)
        if (there) sourceOn.set(key, it.source.id)
        else if (!sourceOn.has(key)) sourceOn.set(key, (await api.copyTake(ctx.projectId, it.source.id)).takeId)
      }
    } catch (e) {
      return (toast(`Couldn't copy the recording: ${e.message}`, 'error'), [])
    }
    const placed = items.map((it) => ({ ...it, id: newId() }))
    await edit((d) => {
      for (const it of placed) {
        if (move) {
          const from = d.tracks.find((t) => t.id === it.fromTrackId)
          if (from) dropPiece(from, from.activeTakeId, it.clip.id)
        }
        const to = d.tracks.find((t) => t.id === it.toTrackId)
        const piece = { start: Math.max(0, it.start), offset: it.clip.offset, length: it.clip.length, id: it.id }
        if (to) placePiece(to, sourceOn.get(`${it.source.id} ${it.toTrackId}`), piece)
      }
    })
    return placed.map((it) => ({ trackId: it.toTrackId, id: it.id }))
  }

  // Select pieces by id once they're on the timeline.
  function pick(placed) {
    ctx.timeline.picks = placed.flatMap(({ trackId, id }) => {
      const track = state.data.tracks.find((t) => t.id === trackId)
      const clip = track && activeTake(track)?.clips.find((c) => c.id === id)
      return clip ? [{ trackId, takeId: track.activeTakeId, clip }] : []
    })
    ctx.wake()
  }

  // ⌘C: remember the selected pieces.
  function copyPicked() {
    const picks = ctx.timeline.livePicks()
    if (!picks.length) return toast('Click a piece first (Shift+click for more), then copy.')
    ctx.clipboard = picks.map((p) => portable(p.trackId, p.clip)).filter(Boolean)
    toast(`Copied ${ctx.clipboard.length === 1 ? 'a piece' : `${ctx.clipboard.length} pieces`}.`)
  }

  const startOf = (items) => Math.min(...items.map((it) => it.clip.start))
  const lengthIn = (it) => clipEnd(it.clip, it.source.info?.duration ?? null) - it.clip.start

  // ⌘V: the copied pieces at the playhead: on the selected track if they came from one track, otherwise
  // each on the track it came from.
  async function paste() {
    const items = ctx.clipboard ?? []
    if (!items.length) return toast('Copy a piece first (⌘C).')
    const oneTrack = new Set(items.map((it) => it.fromTrackId)).size === 1
    const shift = ctx.player.heardPosition() - startOf(items)
    const target = (it) => (oneTrack && ctx.selectedTrack ? ctx.selectedTrack : it.fromTrackId)
    const placed = await placePieces(
      items
        .filter((it) => state.data.tracks.some((t) => t.id === target(it)))
        .map((it) => ({ ...it, toTrackId: target(it), start: it.clip.start + shift })),
    )
    pick(placed)
  }

  // ⌘D: the selected pieces again, straight after them.
  async function duplicatePicked() {
    const items = ctx.timeline
      .livePicks()
      .map((p) => portable(p.trackId, p.clip))
      .filter(Boolean)
    if (!items.length) return toast('Click a piece first (Shift+click for more), then duplicate.')
    const end = Math.max(...items.map((it) => it.clip.start + lengthIn(it)))
    const shift = end - startOf(items)
    pick(await placePieces(items.map((it) => ({ ...it, toTrackId: it.fromTrackId, start: it.clip.start + shift }))))
  }

  // Pieces dragged on the timeline; those dragged onto another track move there.
  function moveClips(changes) {
    const across = changes.filter((c) => c.toTrackId && c.toTrackId !== c.trackId)
    if (across.length) {
      const items = across
        .map((c) => {
          const it = portable(c.trackId, c.clip)
          return it && { ...it, toTrackId: c.toTrackId, start: c.to.start }
        })
        .filter(Boolean)
      return placePieces(items, { move: true }).then(pick)
    }
    edit((d) => {
      for (const { trackId, takeId, clip, to } of changes) {
        const take = d.tracks.find((t) => t.id === trackId)?.takes.find((k) => k.id === takeId)
        const i = take ? take.clips.findIndex((c) => c.id === clip.id) : -1
        if (i >= 0) take.clips[i] = to
      }
      for (const { trackId, takeId } of changes) {
        const take = d.tracks.find((t) => t.id === trackId)?.takes.find((k) => k.id === takeId)
        if (take) take.clips = sortClips(take.clips)
      }
    })
  }

  function deleteTake(track) {
    const takeId = track.activeTakeId
    edit((d) => {
      const t = d.tracks.find((x) => x.id === track.id)
      if (t?.takes.some((k) => k.id === takeId)) dropTake(t, takeId)
    })
  }

  function deleteTrack(track) {
    if (state.data.askBeforeDelete && !confirm(`Delete the track "${track.name}"? Undo brings it back.`)) return
    edit((d) => (d.tracks = d.tracks.filter((t) => t.id !== track.id)))
    ctx.deselect(track.id)
  }

  // The right-click menu, on the ruler or on a piece.
  function openMenu(target) {
    if (ctx.recording) return
    const { loop } = ctx
    if (target.kind === 'ruler') {
      return showMenu(target.event, [
        { label: loop?.active ? 'Turn loop off' : 'Turn loop on', disabled: !loop, action: () => ctx.toggleLoop() },
        { label: 'Remove loop', disabled: !loop, action: () => ctx.setLoop(null) },
      ])
    }
    const { trackId, take, index, time, event } = target
    const track = state.data.tracks.find((t) => t.id === trackId)
    const duration = durationIn(track, take)
    const at = event.altKey ? time : snapToBeat(time, state.data)
    const splitAt = clipIndexAt(take.clips, duration, at) === index ? at : time
    const canSplit = (clips, i) => duration(clips[i]) != null && splitClip(clips, i, splitAt, duration) != null
    const single = take.clips.length === 1
    const whole = restoreWhole(take.clips, take.info?.placement)
    // The edits find the piece by its id when they run: a save may have changed the order since.
    const pieceId = take.clips[index].id
    const onPiece = (change) =>
      editClips(trackId, take.id, (clips) => {
        const i = clips.findIndex((c) => c.id === pieceId)
        return i < 0 ? clips : (change(clips, i) ?? clips)
      })
    showMenu(event, [
      {
        label: 'Split here',
        disabled: !canSplit(take.clips, index),
        action: () => onPiece((c, i) => (duration(c[i]) != null ? splitClip(c, i, splitAt, duration) : null)),
      },
      single
        ? { label: 'Delete take', action: () => deleteTake(track) }
        : { label: 'Delete this piece', action: () => onPiece(removeClip) },
      {
        label: 'Join with next piece',
        disabled: nextInTake(take.clips, index) < 0,
        action: () => onPiece((c, i) => joinNext(c, i, duration)),
      },
      { label: 'Copy', action: () => copyPicked() },
      { label: 'Duplicate', action: () => duplicatePicked() },
      { label: 'Paste at the playhead', disabled: !ctx.clipboard?.length, action: () => paste() },
      {
        label: 'Restore whole take',
        disabled: take.clips.length === 1 && samePlace(take.clips[0], whole[0]),
        action: () => editClips(trackId, take.id, () => whole),
      },
    ])
  }

  return {
    splitAtPlayhead,
    deletePicked,
    moveClips,
    deleteTrack,
    deleteTake,
    openMenu,
    copyPicked,
    paste,
    duplicatePicked,
  }
}
