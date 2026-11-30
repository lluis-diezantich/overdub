import { StreamUpload } from './uploader.js'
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

// One second of mono 32-bit float audio: how much captured audio is gathered before it's sent.
const AUDIO_PIECE_BYTES = 48000 * 4

// Records a take, sending its audio and video to the server while it's being made (see uploader.js),
// so a crash or a closed tab loses at most a second or two.
export class TakeRecorder {
  constructor(engine, stream) {
    this.engine = engine
    this.stream = stream
  }

  // `register(details)` creates the take on the server and resolves to its id; `send(takeId, part, at,
  // blob)` uploads a piece. `onPlay(playAt, from)` lets the caller start the other tracks at the same moment.
  async start(project, { from = 0, onPlay = () => {}, register, send }) {
    const engine = this.engine
    const mimeType = pickMimeType()
    this.hasVideo = this.stream.getVideoTracks().length > 0
    this.recorder = new MediaRecorder(this.stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 8_000_000,
      audioBitsPerSecond: 128_000,
    })
    let takeId
    this.takeId = new Promise((resolve, reject) => (takeId = { resolve, reject }))
    // Nothing is lost if the take isn't registered yet: pieces wait for its id.
    const upload = (part, minBytes) =>
      new StreamUpload(async (at, blob) => send(await this.takeId, part, at, blob), { minBytes })
    this.video = upload('recording', 0)
    this.audio = upload('capture', AUDIO_PIECE_BYTES)
    this.recorder.ondataavailable = (e) => this.video.push(e.data)
    const started = new Promise((resolve) => (this.recorder.onstart = () => resolve(performance.now())))
    this.recorder.start(1000)
    const startedAt = await started

    const countIn = project.click.countIn ? barLength(project) : 0
    this.samples = 0
    const frame = engine.startCapture(engine.now + LEAD, {
      onSamples: (samples) => {
        this.samples += samples.length
        this.audio.push(samples)
      },
    })
    const captureStart = frame / engine.rate
    const playAt = captureStart + countIn
    const timing = {
      ...placement({ from, captureStart, playAt }),
      mediaStart: engine.contextTimeAt(startedAt) - captureStart,
      hasVideo: this.hasVideo,
      mimeType: this.recorder.mimeType || mimeType || 'video/webm',
      sampleRate: engine.rate,
    }
    register(timing).then(takeId.resolve, takeId.reject)
    // Avoid an unhandled rejection if the take never registers; stop() reports it.
    this.takeId.catch(() => {})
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

  // Stop and wait until everything has been sent. Returns the take id and, if part of the recording
  // couldn't be sent, the error (what did arrive is still kept).
  async stop() {
    this.metronome?.stop()
    await this.engine.stopCapture()
    await new Promise((resolve) => setTimeout(resolve, TAIL_MS))
    const stopped = new Promise((resolve) => (this.recorder.onstop = resolve))
    this.recorder.stop()
    await stopped
    const takeId = await this.takeId
    let error = null
    for (const upload of [this.audio, this.video]) {
      try {
        await upload.finish()
      } catch (e) {
        error ??= e
      }
    }
    return { takeId, error, duration: this.samples / this.engine.rate }
  }
}
