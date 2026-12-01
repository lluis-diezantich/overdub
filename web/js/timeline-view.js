import { h } from './dom.js'
import { clipEnd, hasOwnMedia } from './playback.js'
import {
  dragClip,
  hitClip,
  MAX_PX_PER_SEC,
  MIN_PX_PER_SEC,
  peakBetween,
  rulerTicks,
  scrollBy,
  timeToX,
  xToTime,
  zoomAt,
} from './timeline.js'
import { dragLoop, hitLoop, makeLoop } from './loop.js'

export const RULER = 28
export const ROW = 76
const PAD = 6
export const COLORS = ['#6cc3a8', '#e3b04b', '#8fa8e8', '#e88aa8', '#b3d36b', '#d99a6c', '#a98fe0', '#6cc9d9']
// Takes still converting have no length yet; show them this long.
const PENDING_LENGTH = 2

const pickKey = (p) => `${p.trackId}|${p.takeId}|${p.clip.id}`

// Ruler, waveforms, playhead and clip dragging, drawn on one canvas that covers only the visible part.
export class TimelineView {
  constructor(options) {
    // Getters: project, position, recording, selected (a Set of track ids), loop. Actions: onSeek,
    // onSelect(trackId, 'only' | 'add' | 'toggle'), onClips([{ trackId, takeId, clip, to }]), onLoop,
    // onLoopToggle, onLoopRemove, onMenu. peaksUrl(takeId).
    Object.assign(this, options)
    this.view = { left: 0, pxPerSec: 40 }
    this.peaks = new Map()
    this.drag = null
    // The selected pieces, for Delete and dragging together: [{ trackId, takeId, clip }].
    this.picks = []
    this.canvas = h('canvas')
    this.el = h('div.lanes', this.canvas)
    // The page only redraws when something changes (see onRedraw), so every event that can change the
    // picture asks for one.
    const then = (handler) => (e) => {
      handler.call(this, e)
      this.redraw()
    }
    this.canvas.addEventListener('pointerdown', then(this.down))
    this.canvas.addEventListener('pointermove', (e) => {
      this.move(e)
      if (this.drag) this.redraw()
    })
    this.canvas.addEventListener('pointerup', then(this.up))
    this.canvas.addEventListener(
      'pointercancel',
      then(() => (this.drag = null)),
    )
    this.canvas.addEventListener('wheel', then(this.wheel), { passive: false })
    this.canvas.addEventListener('contextmenu', then(this.menu))
    this.canvas.addEventListener('dblclick', then(this.doubleClick))
    new ResizeObserver(() => {
      this.resize()
      this.redraw()
    }).observe(this.el)
  }

  redraw() {
    this.onRedraw?.()
  }

  // True while something is being dragged, so the page keeps drawing every frame.
  get busy() {
    return this.drag != null
  }

  resize() {
    const dpr = window.devicePixelRatio || 1
    const tracks = this.project().tracks.length
    this.width = this.el.clientWidth
    this.height = RULER + Math.max(1, tracks) * ROW
    this.canvas.width = this.width * dpr
    this.canvas.height = this.height * dpr
    this.canvas.style.height = `${this.height}px`
    this.ctx = this.canvas.getContext('2d')
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  loadPeaks(project) {
    for (const track of project.tracks) {
      for (const take of track.takes) {
        if (!hasOwnMedia(take) || this.peaks.has(take.id)) continue
        this.peaks.set(take.id, null)
        fetch(this.peaksUrl(take.id))
          .then((res) => res.json())
          .then((data) => {
            this.peaks.set(take.id, data)
            this.redraw()
          })
          .catch(() => this.peaks.delete(take.id))
      }
    }
  }

  zoom(factor, anchorX = timeToX(this.position(), this.view)) {
    const x = Math.min(this.width, Math.max(0, anchorX))
    this.view = zoomAt(this.view, factor, x)
  }

  // Show the whole of `length` seconds.
  fit(length) {
    const pxPerSec = (this.width * 0.95) / Math.max(length, 1)
    this.view = { left: 0, pxPerSec: Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, pxPerSec)) }
  }

  // Select every piece of every track's take.
  pickAll() {
    this.picks = this.project().tracks.flatMap((track) => {
      const take = track.takes.find((k) => k.id === track.activeTakeId)
      return take ? take.clips.map((clip) => ({ trackId: track.id, takeId: take.id, clip })) : []
    })
  }

  // Keep the playhead in sight while playing.
  follow(position) {
    const x = timeToX(position, this.view)
    if (x > this.width * 0.9 || x < 0)
      this.view = { ...this.view, left: Math.max(0, position - (this.width * 0.1) / this.view.pxPerSec) }
  }

  // The active take of a track, with where each of its pieces comes from and how long that recording is.
  geometry(track) {
    const take = track.takes.find((k) => k.id === track.activeTakeId)
    if (!take) return null
    const source = (clip) => track.takes.find((k) => k.id === (clip.take ?? take.id))
    const duration = (clip) => {
      const info = source(clip)?.info
      return info?.duration ?? (info?.status === 'error' ? 0 : null)
    }
    const shown = (clip) => duration(clip) ?? clip.offset + PENDING_LENGTH
    return { take, source, duration, shown }
  }

  lanePoint(e) {
    const rect = this.canvas.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    return { x, y, lane: y < RULER ? -1 : Math.floor((y - RULER) / ROW) }
  }

  hit(e) {
    const { x, lane } = this.lanePoint(e)
    const track = this.project().tracks[lane]
    const g = track && this.geometry(track)
    if (!g) return { track }
    for (let i = 0; i < g.take.clips.length; i++) {
      const mode = hitClip(g.take.clips[i], g.shown(g.take.clips[i]), x, this.view)
      if (mode) return { track, g, index: i, mode }
    }
    return { track }
  }

  down(e) {
    if (e.button !== 0) return
    const { x, lane } = this.lanePoint(e)
    if (lane < 0) {
      // On the ruler: drag a loop's edges or middle, drag elsewhere to make a loop, or click to move the playhead.
      this.canvas.setPointerCapture(e.pointerId)
      const loop = this.loop()
      const mode = hitLoop(loop, x, this.view)
      this.drag = mode ? { mode: `loop-${mode}`, startX: x, original: loop } : { mode: 'ruler', startX: x }
      return
    }
    const { track, g, index, mode } = this.hit(e)
    if (!track) return
    const pick = mode && { trackId: track.id, takeId: g.take.id, clip: g.take.clips[index] }
    if (e.shiftKey) {
      // Shift+click adds a piece (or a track) to the selection, or takes it out.
      if (pick) {
        const had = this.isPicked(pick)
        this.picks = had ? this.picks.filter((p) => pickKey(p) !== pickKey(pick)) : [...this.picks, pick]
        if (!had) this.onSelect(track.id, 'add')
      } else this.onSelect(track.id, 'toggle')
      return
    }
    // Dragging one of several selected pieces moves them all; otherwise this piece becomes the selection.
    const group = pick && mode === 'move' && this.isPicked(pick) && this.livePicks().length > 1
    if (!group) {
      this.picks = pick ? [pick] : []
      this.onSelect(track.id, 'only')
    }
    if (!mode) return
    this.canvas.setPointerCapture(e.pointerId)
    const original = g.take.clips[index]
    this.drag = {
      mode,
      trackId: track.id,
      takeId: g.take.id,
      index,
      startX: x,
      original,
      draft: original,
      g,
      group,
      lane,
    }
  }

  isPicked(pick) {
    const key = pickKey(pick)
    return this.picks.some((p) => pickKey(p) === key)
  }

  // The selected pieces that still exist, with where they are in their take now.
  livePicks() {
    const out = []
    for (const p of this.picks) {
      const track = this.project().tracks.find((t) => t.id === p.trackId)
      if (!track || track.activeTakeId !== p.takeId) continue
      const clips = track.takes.find((k) => k.id === p.takeId).clips
      const index = clips.findIndex((c) => c.id === p.clip.id)
      // The piece as it is now (it may have been moved or trimmed since it was picked).
      if (index >= 0) out.push({ ...p, clip: clips[index], index })
    }
    return out
  }

  move(e) {
    const { x } = this.lanePoint(e)
    const drag = this.drag
    if (!drag) {
      if (this.lanePoint(e).lane < 0) {
        const loopMode = hitLoop(this.loop(), x, this.view)
        this.canvas.style.cursor = loopMode === 'move' ? 'grab' : loopMode ? 'ew-resize' : 'text'
        return
      }
      const { mode } = this.hit(e)
      this.canvas.style.cursor = mode === 'move' ? 'grab' : mode ? 'ew-resize' : 'default'
      return
    }
    const delta = (x - drag.startX) / this.view.pxPerSec
    const options = { snap: !e.altKey, project: this.project() }
    if (drag.mode === 'ruler' || drag.mode === 'loop-new') {
      if (drag.mode === 'ruler' && Math.abs(x - drag.startX) < 4) return
      drag.mode = 'loop-new'
      return this.onLoop(makeLoop(xToTime(drag.startX, this.view), xToTime(x, this.view), options))
    }
    if (drag.mode.startsWith('loop-')) {
      if (!drag.moved && Math.abs(x - drag.startX) < 4) return
      drag.moved = true
      return this.onLoop(dragLoop(drag.original, drag.mode.slice(5), delta, options))
    }
    drag.draft = dragClip(drag.original, drag.g.duration(drag.original), drag.mode, delta, options)
    if (drag.mode === 'move') drag.lanes = this.laneShift(drag, this.lanePoint(e).lane - drag.lane)
    if (drag.group) {
      // Every selected piece moves by what the dragged one moved, and none goes before the start.
      const picks = this.livePicks()
      const shift = Math.max(drag.draft.start - drag.original.start, -Math.min(...picks.map((p) => p.clip.start)))
      drag.drafts = new Map(
        picks.map((p) => [pickKey(p), { ...p.clip, start: Math.round((p.clip.start + shift) * 1e6) / 1e6 }]),
      )
    }
  }

  // How many tracks up or down the dragged pieces go: as far as asked while every one stays on a track.
  laneShift(drag, wanted) {
    const tracks = this.project().tracks
    const lanes = (drag.group ? this.livePicks().map((p) => p.trackId) : [drag.trackId]).map((id) =>
      tracks.findIndex((t) => t.id === id),
    )
    return Math.max(-Math.min(...lanes), Math.min(tracks.length - 1 - Math.max(...lanes), wanted))
  }

  // The track a piece on `trackId` lands on after the drag.
  targetTrack(drag, trackId) {
    const tracks = this.project().tracks
    return tracks[tracks.findIndex((t) => t.id === trackId) + (drag.lanes ?? 0)]?.id ?? trackId
  }

  up(e) {
    const drag = this.drag
    this.drag = null
    if (!drag) return
    this.canvas.releasePointerCapture(e.pointerId)
    if (drag.mode === 'ruler') return this.onSeek(Math.max(0, xToTime(drag.startX, this.view)))
    // A click on the loop (without dragging it) turns it on or off.
    if (drag.mode.startsWith('loop-') && drag.mode !== 'loop-new' && !drag.moved) return this.onLoopToggle()
    if (drag.mode.startsWith('loop-')) return
    if (JSON.stringify(drag.draft) === JSON.stringify(drag.original) && !drag.lanes) return
    const changes = (
      drag.group
        ? this.livePicks().map((p) => ({ ...p, to: drag.drafts?.get(pickKey(p)) ?? p.clip }))
        : [{ trackId: drag.trackId, takeId: drag.takeId, clip: drag.original, to: drag.draft }]
    ).map((c) => ({ ...c, toTrackId: this.targetTrack(drag, c.trackId) }))
    this.picks = changes.map((c) => ({ trackId: c.trackId, takeId: c.takeId, clip: c.to }))
    this.onClips(changes)
  }

  doubleClick(e) {
    const { x, lane } = this.lanePoint(e)
    if (lane < 0 && hitLoop(this.loop(), x, this.view)) this.onLoopRemove()
  }

  menu(e) {
    e.preventDefault()
    const { x, lane } = this.lanePoint(e)
    if (lane < 0) return this.onMenu({ kind: 'ruler', event: e })
    const { track, g, index } = this.hit(e)
    if (!track) return
    this.onSelect(track.id)
    if (g && index != null) {
      const pick = { trackId: track.id, takeId: g.take.id, clip: g.take.clips[index] }
      if (!this.isPicked(pick)) this.picks = [pick]
      this.onMenu({ kind: 'clip', trackId: track.id, take: g.take, index, time: xToTime(x, this.view), event: e })
    }
  }

  wheel(e) {
    const { x } = this.lanePoint(e)
    if (e.ctrlKey || e.metaKey) {
      // Trackpad pinch arrives as a wheel event with ctrlKey set.
      e.preventDefault()
      this.zoom(Math.exp(-e.deltaY * 0.01), x)
    } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      e.preventDefault()
      this.view = scrollBy(this.view, e.deltaX || e.deltaY)
    }
  }

  draw() {
    if (!this.ctx) this.resize()
    const project = this.project()
    if (this.height !== RULER + Math.max(1, project.tracks.length) * ROW || this.width !== this.el.clientWidth)
      this.resize()
    const { ctx, width, height, view } = this
    ctx.clearRect(0, 0, width, height)
    this.drawRuler(project)
    project.tracks.forEach((track, i) => this.drawLane(track, i))
    const recording = this.recording()
    if (recording) {
      const lane = project.tracks.findIndex((t) => t.id === recording.trackId)
      const x0 = timeToX(recording.from, view)
      const x1 = timeToX(Math.max(recording.from, this.position()), view)
      ctx.fillStyle = 'rgb(232 85 63 / 0.35)'
      ctx.fillRect(x0, RULER + lane * ROW + PAD, x1 - x0, ROW - 2 * PAD)
    }
    this.drawLoop()
    const px = timeToX(this.position(), view)
    ctx.fillStyle = '#e9e6df'
    ctx.fillRect(Math.max(0, Math.round(px) - 1), 0, 2, height)
  }

  drawLoop() {
    const loop = this.loop()
    if (!loop) return
    const { ctx, height, view } = this
    const x0 = timeToX(loop.start, view)
    const x1 = timeToX(loop.end, view)
    ctx.fillStyle = loop.active ? 'rgb(108 195 168 / 0.55)' : 'rgb(154 152 144 / 0.35)'
    ctx.fillRect(x0, 0, x1 - x0, 6)
    ctx.fillStyle = loop.active ? 'rgb(108 195 168 / 0.08)' : 'rgb(154 152 144 / 0.05)'
    ctx.fillRect(x0, 6, x1 - x0, height - 6)
    ctx.fillStyle = loop.active ? '#6cc3a8' : '#9a9890'
    ctx.fillRect(Math.round(x0), 0, 1, height)
    ctx.fillRect(Math.round(x1) - 1, 0, 1, height)
  }

  drawRuler(project) {
    const { ctx, width, height, view } = this
    ctx.fillStyle = '#1d2026'
    ctx.fillRect(0, 0, width, RULER)
    ctx.font = '11px system-ui, sans-serif'
    for (const tick of rulerTicks(view, width, project)) {
      const x = Math.round(timeToX(tick.time, view)) + 0.5
      ctx.fillStyle = tick.kind === 'bar' ? '#3a404b' : '#262a31'
      ctx.fillRect(x, RULER, 1, height - RULER)
      ctx.fillStyle = tick.kind === 'bar' ? '#9a9890' : '#5a5d63'
      ctx.fillRect(x, tick.kind === 'bar' ? 10 : 20, 1, RULER - (tick.kind === 'bar' ? 10 : 20))
      if (tick.label) ctx.fillText(tick.label, x + 4, 12)
    }
  }

  drawLane(track, i) {
    const { ctx, width, view } = this
    const y = RULER + i * ROW
    ctx.fillStyle = this.selected().has(track.id) ? 'rgb(108 195 168 / 0.07)' : 'transparent'
    ctx.fillRect(0, y, width, ROW)
    ctx.fillStyle = '#2c313a'
    ctx.fillRect(0, y + ROW - 1, width, 1)
    const g = this.geometry(track)
    if (!g) return
    const color = COLORS[track.gridSlot % COLORS.length]
    const dim = track.muted || (this.project().tracks.some((t) => t.solo) && !track.solo)
    g.take.clips.forEach((original, index) => {
      const drag = this.drag
      const key = pickKey({ trackId: track.id, takeId: g.take.id, clip: original })
      const draft = drag?.drafts?.get(key) ?? (drag && drag.takeId === g.take.id && drag.index === index && drag.draft)
      const clip = draft || original
      const x0 = timeToX(clip.start, view)
      const x1 = timeToX(clipEnd(clip, g.shown(clip)), view)
      if (x1 < 0 || x0 > width) return
      // A piece being dragged onto another track is drawn there.
      const top = y + PAD + (draft ? (drag.lanes ?? 0) * ROW : 0)
      const hgt = ROW - 2 * PAD
      ctx.globalAlpha = dim ? 0.35 : 1
      ctx.fillStyle = 'rgb(255 255 255 / 0.06)'
      ctx.fillRect(x0, top, x1 - x0, hgt)
      const picked = this.isPicked({ trackId: track.id, takeId: g.take.id, clip: original })
      ctx.fillStyle = picked ? 'rgb(255 255 255 / 0.14)' : 'rgb(255 255 255 / 0)'
      ctx.fillRect(x0, top, x1 - x0, hgt)
      ctx.strokeStyle = color
      ctx.lineWidth = picked ? 3 : 1
      ctx.strokeRect(x0 + 0.5, top + 0.5, x1 - x0 - 1, hgt - 1)
      ctx.lineWidth = 1
      const source = g.source(clip)
      const peaks = source && this.peaks.get(source.id)
      if (peaks) {
        ctx.fillStyle = color
        const mid = top + hgt / 2
        const step = 1 / view.pxPerSec
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(width, x1); x++) {
          const t = clip.offset + (xToTime(x, view) - clip.start)
          const p = peakBetween(peaks.peaks, peaks.rate, t, t + step)
          // Square root so quiet takes still show their shape.
          const half = Math.max(0.5, Math.sqrt(p) * (hgt / 2 - 2))
          ctx.fillRect(x, mid - half, 1, half * 2)
        }
      } else {
        ctx.fillStyle = '#9a9890'
        ctx.font = '12px system-ui, sans-serif'
        const status = source?.info?.status
        const text = status === 'error' ? 'Problem' : status === 'ready' ? '' : 'Converting…'
        ctx.fillText(text, Math.max(x0, 0) + 8, top + hgt / 2 + 4)
      }
      ctx.globalAlpha = 1
    })
  }
}
