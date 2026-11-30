import { encodeWav } from './wav.js'
import { barLength } from './music.js'
import { Metronome } from './metronome.js'

const MIME_TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
// Scheduling a little ahead keeps the start of capture and playback exact.
const LEAD = 0.2
// The camera keeps recording a little longer so its audio covers the whole capture.
const TAIL_MS = 400

export function pickMimeType(isSupported = (t) => MediaRecorder.isTypeSupported(t)) {
  return MIME_TYPES.find(isSupported) ?? ''
}

// Where a recording sits on the timeline, from the context times of its first sample and of the
// moment the timeline position `from` plays.
export function placement({ from, captureStart, playAt }) {
  return { recordStart: from - (playAt - captureStart), recordFrom: from }
}

export class TakeRecorder {
  constructor(engine, stream) {
    this.engine = engine
    this.stream = stream
  }

  // `onPlay(playAt, from)` lets the caller start the other tracks at the same moment.
  async start(project, { from = 0, onPlay = () => {} } = {}) {
    const engine = this.engine
    const mimeType = pickMimeType()
    this.media = []
    this.recorder = new MediaRecorder(this.stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 8_000_000,
      audioBitsPerSecond: 128_000,
    })
    this.recorder.ondataavailable = (e) => e.data.size && this.media.push(e.data)
    const started = new Promise((resolve) => (this.recorder.onstart = () => resolve(performance.now())))
    this.recorder.start(1000)
    const startedAt = await started

    const countIn = project.click.countIn ? barLength(project) : 0
    const frame = engine.startCapture(engine.now + LEAD)
    const captureStart = frame / engine.rate
    const playAt = captureStart + countIn
    this.timing = {
      ...placement({ from, captureStart, playAt }),
      mediaStart: engine.contextTimeAt(startedAt) - captureStart,
    }
    const toContext = (t) => playAt + (t - from)
    if (countIn || project.click.enabled) {
      this.metronome = new Metronome(engine, project, toContext, {
        from: from - countIn,
        until: project.click.enabled ? Infinity : from,
      })
    }
    onPlay(playAt, from)
    return { playAt, countIn }
  }

  async stop() {
    this.metronome?.stop()
    const { chunks } = await this.engine.stopCapture()
    await new Promise((resolve) => setTimeout(resolve, TAIL_MS))
    const stopped = new Promise((resolve) => (this.recorder.onstop = resolve))
    this.recorder.stop()
    await stopped
    const samples = chunks.reduce((n, c) => n + c.length, 0)
    return {
      ...this.timing,
      duration: samples / this.engine.rate,
      capture: encodeWav(chunks, this.engine.rate),
      media: new Blob(this.media, { type: this.recorder.mimeType || 'video/webm' }),
      hasVideo: this.stream.getVideoTracks().length > 0,
    }
  }
}
