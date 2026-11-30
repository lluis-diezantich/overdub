import { activeTake, clipSchedule, isAudible } from './playback.js'

const START_DELAY = 0.05
const RAMP = 0.01

// Plays the active takes of all tracks on the engine's AudioContext, so they start sample-accurately together.
export class Player {
  constructor(engine, audioUrl) {
    this.engine = engine
    this.audioUrl = audioUrl
    this.buffers = new Map()
    this.loading = new Map()
    this.playing = null
    this.position = 0
  }

  // Decode the audio of every ready take that isn't loaded yet.
  load(project) {
    const jobs = []
    for (const track of project.tracks) {
      for (const take of track.takes) {
        if (take.info?.status !== 'ready' || this.buffers.has(take.id) || this.loading.has(take.id)) continue
        const job = fetch(this.audioUrl(take.id))
          .then((res) => res.arrayBuffer())
          // An offline context can decode before the user has interacted with the page.
          .then((data) => new OfflineAudioContext(1, 1, 48000).decodeAudioData(data))
          .then((buffer) => this.buffers.set(take.id, buffer))
          .finally(() => this.loading.delete(take.id))
        this.loading.set(take.id, job)
        jobs.push(job)
      }
    }
    return Promise.allSettled(jobs)
  }

  get isPlaying() {
    return this.playing != null
  }

  // Start playing from timeline position `from` at context time `at`; `exclude` is a track being recorded.
  play(project, from, { at, exclude = null } = {}) {
    this.stop()
    const ctx = this.engine.ctx
    at ??= ctx.currentTime + START_DELAY
    const sources = []
    const gains = new Map()
    for (const track of project.tracks) {
      const take = activeTake(track)
      const buffer = take && this.buffers.get(take.id)
      if (!buffer || track.id === exclude) continue
      const gain = ctx.createGain()
      gain.gain.value = isAudible(track, project.tracks) ? track.volume : 0
      gain.connect(this.engine.master)
      gains.set(track.id, gain)
      for (const clip of take.clips) {
        const s = clipSchedule(clip, take.info.duration, from)
        if (!s || s.offset >= buffer.duration) continue
        const src = ctx.createBufferSource()
        src.buffer = buffer
        src.connect(gain)
        src.start(at + s.delay, s.offset, s.length)
        sources.push(src)
      }
    }
    this.playing = { from, at, sources, gains, exclude }
  }

  stop() {
    if (!this.playing) return
    this.position = this.currentPosition()
    for (const src of this.playing.sources) src.stop()
    for (const gain of this.playing.gains.values()) gain.disconnect()
    this.playing = null
  }

  seek(position) {
    this.position = Math.max(0, position)
  }

  // Follow mute, solo and volume changes without restarting playback.
  updateMix(project, overrides = {}) {
    if (!this.playing) return
    const now = this.engine.ctx.currentTime
    for (const track of project.tracks) {
      const gain = this.playing.gains.get(track.id)
      if (!gain) continue
      const volume = overrides[track.id] ?? track.volume
      gain.gain.setTargetAtTime(isAudible(track, project.tracks) ? volume : 0, now, RAMP)
    }
  }

  // Position of what is being scheduled now.
  currentPosition() {
    if (!this.playing) return this.position
    return this.playing.from + Math.max(0, this.engine.ctx.currentTime - this.playing.at)
  }

  // Position of what is being heard now, which is what the video should show.
  heardPosition() {
    if (!this.playing) return this.position
    const elapsed = this.engine.ctx.currentTime - this.engine.outputDelay - this.playing.at
    return this.playing.from + Math.max(0, elapsed)
  }
}
