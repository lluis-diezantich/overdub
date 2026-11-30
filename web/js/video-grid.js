import { h } from './dom.js'
import { activeTake, gridLayout, gridTracks, takeTimeAt, videoCorrection } from './playback.js'

// The video of every audible track, in a grid that matches the export, kept in step with the audio clock.
export class VideoGrid {
  constructor(videoUrl) {
    this.videoUrl = videoUrl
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
      const take = activeTake(track)
      const key = `${track.id}:${take.id}`
      let tile = this.tiles.get(key)
      if (!tile) {
        const video = h('video', { src: this.videoUrl(take.id), muted: true, playsInline: true, preload: 'auto' })
        tile = { video, label: h('span.label'), el: null, lead: 0.05, seeked: false }
        tile.el = h('div.tile', video, tile.label)
      }
      tile.track = track
      tile.take = take
      tile.label.textContent = track.name
      keep.set(key, tile)
    }
    for (const [key, tile] of this.tiles) {
      if (!keep.has(key)) {
        tile.video.pause()
        tile.video.removeAttribute('src')
        tile.video.load()
      }
    }
    this.tiles = keep
    this.el.replaceChildren(...[...keep.values()].map((t) => t.el))
    this.el.classList.toggle('empty', keep.size === 0)
  }

  sync(position, playing) {
    for (const tile of this.tiles.values()) {
      const { video, take, el } = tile
      const clip = take.clips.find((c) => takeTimeAt(c, take.info.duration, position) != null)
      const t = clip ? takeTimeAt(clip, take.info.duration, position) : null
      el.classList.toggle('idle', t == null)
      el.dataset.expected = t ?? ''
      if (t == null) {
        if (!video.paused) video.pause()
        continue
      }
      if (!playing) {
        if (!video.paused) video.pause()
        if (!video.seeking && Math.abs(video.currentTime - t) > 0.02) video.currentTime = t
        continue
      }
      if (video.seeking) continue
      const drift = video.currentTime - t
      if (tile.seeked) {
        // Seeking takes time while the audio carries on: aim further ahead next time if it landed late.
        tile.lead = Math.min(0.5, Math.max(0, tile.lead - drift))
        tile.seeked = false
      }
      const { seek, rate } = videoCorrection(drift)
      if (video.paused || seek) {
        video.currentTime = t + tile.lead
        tile.seeked = true
        if (video.paused) video.play().catch(() => {})
        continue
      }
      if (video.playbackRate !== rate) video.playbackRate = rate
    }
  }

  pause() {
    for (const { video } of this.tiles.values()) video.pause()
  }
}
