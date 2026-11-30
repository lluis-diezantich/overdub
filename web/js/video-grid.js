import { h } from './dom.js'
import { gridLayout, gridTracks, pieces, takeTimeAt, videoCorrection } from './playback.js'

// The video of every audible track, in a grid that matches the export, kept in step with the audio clock.
// A tile has one video per recording its pieces come from, and shows the one playing now. Only the one
// shown and the next one due are loaded, so a track recorded on many times doesn't hold many videos open.
const PRELOAD = 3
export class VideoGrid {
  // `onSwap(trackId, otherTrackId)`: a tile was dragged onto another, to swap their places.
  constructor(videoUrl, { onSwap = () => {} } = {}) {
    this.videoUrl = videoUrl
    this.onSwap = onSwap
    this.el = h('div.grid')
    this.tiles = new Map()
  }

  render(project, exclude = null) {
    const tracks = gridTracks(project.tracks).filter((t) => t.id !== exclude)
    const { cols, rows } = gridLayout(tracks.length)
    this.el.style.gridTemplateColumns = `repeat(${cols}, 1fr)`
    this.el.style.gridTemplateRows = `repeat(${rows}, 1fr)`
    const keep = new Map()
    for (const track of tracks) {
      let tile = this.tiles.get(track.id)
      if (!tile) {
        tile = { videos: new Map(), label: h('span.label'), el: null, shown: null }
        tile.el = this.draggable(h('div.tile', { title: 'Drag onto another to swap their places' }, tile.label))
      }
      tile.pieces = pieces(track).filter((p) => p.source.info.hasVideo)
      const sources = new Set(tile.pieces.map((p) => p.source.id))
      for (const [id, v] of tile.videos) {
        if (!sources.has(id)) {
          unload(v.video)
          v.video.remove()
          tile.videos.delete(id)
        }
      }
      for (const id of sources) {
        if (tile.videos.has(id)) continue
        const video = h('video', { muted: true, playsInline: true, preload: 'auto' })
        tile.el.prepend(video)
        tile.videos.set(id, { video, url: this.videoUrl(id), loaded: false, lead: 0.05, seeked: false })
      }
      tile.label.textContent = track.name
      tile.el.dataset.track = track.id
      keep.set(track.id, tile)
    }
    for (const [id, tile] of this.tiles) if (!keep.has(id)) for (const v of tile.videos.values()) unload(v.video)
    this.tiles = keep
    this.el.replaceChildren(...[...keep.values()].map((t) => t.el))
    this.el.classList.toggle('empty', keep.size === 0)
  }

  sync(position, playing) {
    for (const tile of this.tiles.values()) {
      const current = tile.pieces.find((p) => takeTimeAt(p.clip, p.duration, position) != null)
      const t = current ? takeTimeAt(current.clip, current.duration, position) : null
      // Between pieces, keep showing the last one, dimmed.
      if (current) tile.shown = current.source.id
      tile.shown ??= tile.pieces[0]?.source.id
      tile.el.classList.toggle('idle', t == null)
      tile.el.dataset.expected = t ?? ''
      const next = playing
        ? tile.pieces.find((p) => p.clip.start > position && p.clip.start - position < PRELOAD)
        : null
      const needed = new Set([tile.shown, current?.source.id, next?.source.id])
      for (const [id, v] of tile.videos) {
        if (needed.has(id) && !v.loaded) {
          v.video.src = v.url
          v.loaded = true
          // Seek ahead to where the next piece starts, so it's ready when it's due.
          if (next?.source.id === id && id !== current?.source.id) v.video.currentTime = next.clip.offset
        } else if (!needed.has(id) && v.loaded) {
          unload(v.video)
          v.loaded = false
          v.seeked = false
        }
      }
      for (const [id, v] of tile.videos) {
        const visible = id === tile.shown
        v.video.hidden = !visible
        if (!visible || t == null || !current || current.source.id !== id) {
          if (!v.video.paused) v.video.pause()
          continue
        }
        follow(v, t, playing)
      }
    }
  }

  draggable(el) {
    el.draggable = true
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-takestack-track', el.dataset.track)
      e.dataTransfer.effectAllowed = 'move'
    })
    const isTile = (e) => e.dataTransfer.types.includes('application/x-takestack-track')
    el.addEventListener('dragover', (e) => {
      if (!isTile(e)) return
      e.preventDefault()
      el.classList.add('drop-target')
    })
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'))
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop-target')
      const from = e.dataTransfer.getData('application/x-takestack-track')
      if (!from || from === el.dataset.track) return
      e.preventDefault()
      this.onSwap(from, el.dataset.track)
    })
    return el
  }

  pause() {
    for (const tile of this.tiles.values()) for (const v of tile.videos.values()) v.video.pause()
  }
}

function follow(v, t, playing) {
  const { video } = v
  if (!playing) {
    if (!video.paused) video.pause()
    if (!video.seeking && Math.abs(video.currentTime - t) > 0.02) video.currentTime = t
    return
  }
  if (video.seeking) return
  const drift = video.currentTime - t
  if (v.seeked) {
    // Seeking takes time while the audio carries on: aim further ahead next time if it landed late.
    v.lead = Math.min(0.5, Math.max(0, v.lead - drift))
    v.seeked = false
  }
  const { seek, rate } = videoCorrection(drift)
  if (video.paused || seek) {
    video.currentTime = t + v.lead
    v.seeked = true
    if (video.paused) video.play().catch(() => {})
    return
  }
  if (video.playbackRate !== rate) video.playbackRate = rate
}

function unload(video) {
  video.pause()
  video.removeAttribute('src')
  video.load()
}
