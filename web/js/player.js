import { hasOwnMedia, isAudible, pieces } from './playback.js'
import { clipWindow, fadeLength } from './edits.js'
import { firstSegment, nextSegment, positionAt } from './loop.js'
import { Metronome } from './metronome.js'

const START_DELAY = 0.05
const RAMP = 0.01
// Stopping fades out over this long, so it doesn't click.
const STOP_FADE = 0.015
// Loop repeats are scheduled this far ahead.
const LOOP_AHEAD = 1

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
  // Resolves to whether anything new was loaded.
  load(project) {
    const jobs = []
    for (const track of project.tracks) {
      for (const take of track.takes) {
        if (!hasOwnMedia(take) || this.buffers.has(take.id) || this.loading.has(take.id)) continue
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
    return Promise.allSettled(jobs).then((results) => results.some((r) => r.status === 'fulfilled'))
  }

  get isPlaying() {
    return this.playing != null
  }

  // Start playing from timeline position `from` at context time `at`. `exclude` is a track being recorded:
  // it plays until `excludeFrom` (where recording starts, after a pre-roll) and is silent from there.
  // With a `loop`, playback goes back to its start each time it reaches its end. With `click`, the
  // project's click plays along if it's on; `countIn` seconds of clicks come first.
  play(project, from, { at, exclude = null, excludeFrom = -Infinity, loop = null, click = false, countIn = 0 } = {}) {
    this.stop()
    const ctx = this.engine.ctx
    at ??= ctx.currentTime + START_DELAY + countIn
    const gains = new Map()
    for (const track of project.tracks) {
      if ((track.id === exclude && excludeFrom <= from) || !pieces(track).length) continue
      const gain = ctx.createGain()
      gain.gain.value = isAudible(track, project.tracks) ? track.volume : 0
      gain.connect(this.engine.master)
      gains.set(track.id, gain)
    }
    // Where and when it started, so a restart during the count-in keeps it.
    const start = { from, at, countIn }
    this.playing = { project, exclude, excludeFrom, loop, gains, sources: new Set(), segments: [], start }
    this.addSegment(firstSegment(from, at, loop))
    this.extend()
    if (click && (project.click.enabled || countIn)) {
      this.playing.metronome = new Metronome(this.engine, project, (t) => at + (t - from), {
        from: from - countIn,
        until: project.click.enabled ? Infinity : from,
        loop,
      })
    }
    // A timer rather than the page's drawing, which stops in a background tab.
    if (loop) this.playing.timer = setInterval(() => this.extend(), 250)
  }

  addSegment(segment) {
    const { project, gains, sources, exclude, excludeFrom } = this.playing
    const ctx = this.engine.ctx
    this.playing.segments.push(segment)
    if (this.playing.segments.length > 8) this.playing.segments.shift()
    for (const track of project.tracks) {
      const gain = gains.get(track.id)
      if (!gain) continue
      const to = track.id === exclude ? Math.min(segment.to, excludeFrom) : segment.to
      for (const { clip, source, duration } of pieces(track)) {
        const buffer = this.buffers.get(source.id)
        const w = buffer && clipWindow(clip, duration, segment.from, to)
        if (!w || w.offset >= buffer.duration) continue
        const t0 = segment.at + w.delay
        const t1 = t0 + w.length
        const fade = fadeLength(w.length)
        // Every piece fades in and out over a few milliseconds so cuts and loop jumps don't click.
        const envelope = ctx.createGain()
        envelope.gain.setValueAtTime(0, t0)
        envelope.gain.linearRampToValueAtTime(1, t0 + fade)
        envelope.gain.setValueAtTime(1, t1 - fade)
        envelope.gain.linearRampToValueAtTime(0, t1)
        envelope.connect(gain)
        const src = ctx.createBufferSource()
        src.buffer = buffer
        src.connect(envelope)
        src.onended = () => {
          sources.delete(src)
          envelope.disconnect()
        }
        src.start(t0, w.offset, w.length)
        sources.add(src)
      }
    }
  }

  // Schedule the next loop repeats; call regularly while playing.
  extend() {
    const playing = this.playing
    if (!playing?.loop) return
    let last = playing.segments.at(-1)
    while (last.to !== Infinity && last.at + (last.to - last.from) < this.engine.ctx.currentTime + LOOP_AHEAD) {
      this.addSegment(nextSegment(last, playing.loop))
      last = playing.segments.at(-1)
    }
  }

  stop() {
    if (!this.playing) return
    this.position = this.currentPosition()
    const now = this.engine.ctx.currentTime
    const end = now + STOP_FADE
    const gains = [...this.playing.gains.values()]
    for (const gain of gains) {
      gain.gain.cancelScheduledValues(now)
      gain.gain.setValueAtTime(gain.gain.value, now)
      gain.gain.linearRampToValueAtTime(0, end)
    }
    for (const src of this.playing.sources) {
      src.onended = null
      src.stop(end)
    }
    setTimeout(() => gains.forEach((g) => g.disconnect()), (STOP_FADE + 0.05) * 1000)
    clearInterval(this.playing.timer)
    this.playing.metronome?.stop()
    this.playing = null
  }

  // Play again from where playback will be when the new start is heard, e.g. after an edit.
  restart(project, options) {
    if (!this.playing) return
    const { start } = this.playing
    const at = this.engine.ctx.currentTime + START_DELAY
    if (at < start.at) return this.play(project, start.from, { ...options, at: start.at, countIn: start.countIn })
    this.play(project, positionAt(this.playing.segments, at), { ...options, at })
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
    return positionAt(this.playing.segments, this.engine.ctx.currentTime)
  }

  // Position of what is being heard now, which is what the video should show.
  heardPosition() {
    if (!this.playing) return this.position
    return positionAt(this.playing.segments, this.engine.ctx.currentTime - this.engine.outputDelay)
  }
}
