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

// Where a recording sits on the timeline. Playback starts at timeline position `playFrom` (before
// `from` with a pre-roll) at context time `playAt`; the first sample was captured at `captureStart`;
// the take begins at `from`.
export function placement({ from, playFrom = from, captureStart, playAt }) {
  return { recordStart: playFrom - (playAt - captureStart), recordFrom: from }
}

// How much to play before the playhead: the project's pre-roll bars, but not before the start.
export function preRollFor(project, from) {
  return Math.min(from, (project.preRollBars ?? 1) * barLength(project))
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
  // blob)` uploads a piece. `onPlay(playAt, playFrom)` lets the caller start the tracks at the same
  // moment: playback starts `preRoll` seconds before `from`, where the take begins.
  // With a `loop` (from `from` to `loop.end`), playback and the click go round it until stopped.
  async start(project, { from = 0, preRoll = 0, loop = null, onPlay = () => {}, register, send }) {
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
    const playFrom = from - preRoll
    const timing = {
      ...placement({ from, playFrom, captureStart, playAt }),
      mediaStart: engine.contextTimeAt(startedAt) - captureStart,
      hasVideo: this.hasVideo,
      mimeType: this.recorder.mimeType || mimeType || 'video/webm',
      sampleRate: engine.rate,
      ...(loop ? { loop: { end: loop.end } } : {}),
    }
    register(timing).then(takeId.resolve, takeId.reject)
    // Avoid an unhandled rejection if the take never registers; stop() reports it.
    this.takeId.catch(() => {})
    const toContext = (t) => playAt + (t - playFrom)
    if (countIn || project.click.enabled) {
      this.metronome = new Metronome(engine, project, toContext, {
        from: playFrom - countIn,
        until: project.click.enabled ? Infinity : playFrom,
        loop,
      })
    }
    onPlay(playAt, playFrom)
    // `punchAt` is the context time recording takes over, after the count-in and the pre-roll.
    return { playAt, countIn, punchAt: playAt + preRoll }
  }

  // Give up on a recording that couldn't start properly, freeing the microphone capture.
  abort() {
    this.metronome?.stop()
    if (this.engine.capture) this.engine.stopCapture().catch(() => {})
    if (this.recorder?.state !== 'inactive') this.recorder?.stop()
  }

  // Stop and wait until everything has been sent. Returns the take id and, if part of the recording
  // couldn't be sent, the error (what did arrive is still kept).
  async stop() {
    this.metronome?.stop()
    await this.engine.stopCapture()
    await new Promise((resolve) => setTimeout(resolve, TAIL_MS))
    // A recorder whose camera or microphone went away has stopped by itself and won't say so again.
    if (this.recorder.state !== 'inactive') {
      const stopped = new Promise((resolve) => (this.recorder.onstop = resolve))
      this.recorder.stop()
      await stopped
    }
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
