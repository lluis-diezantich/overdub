export const SAMPLE_RATE = 48000

// One AudioContext for playback, clicks and capture: everything shares its sample clock.
export class Engine {
  constructor() {
    this.ctx = null
    this.node = null
    this.source = null
    this.onLevel = () => {}
    this.capture = null
  }

  // Playback alone doesn't need the microphone.
  async ensure() {
    this.ready ??= this.setup(SAMPLE_RATE)
    await this.ready
    if (this.ctx.state !== 'running') await this.ctx.resume()
    return this.ctx
  }

  // `channel` picks one channel of a several-channel input ('1', '2'…); 'mix' records them mixed to mono.
  async open(stream, { channel = 'mix' } = {}) {
    this.ready ??= this.setup(SAMPLE_RATE)
    await this.ready
    this.source?.disconnect()
    this.splitter?.disconnect()
    this.source = this.ctx.createMediaStreamSource(stream)
    let input = this.source
    if (channel !== 'mix') {
      const count = stream.getAudioTracks()[0]?.getSettings().channelCount ?? 1
      this.splitter = this.ctx.createChannelSplitter(Math.max(count, 2))
      this.source.connect(this.splitter)
      input = { connect: (node) => this.splitter.connect(node, Number(channel) - 1) }
    }
    input.connect(this.node)
    input.connect(this.monitor)
    await this.ctx.resume()
  }

  // Play through this output device ('' for the system's default).
  async setOutput(deviceId) {
    this.ready ??= this.setup(SAMPLE_RATE)
    await this.ready
    if (this.ctx.setSinkId && (this.ctx.sinkId || '') !== deviceId) await this.ctx.setSinkId(deviceId)
  }

  async setup(rate) {
    const options = { latencyHint: 'interactive', ...(rate ? { sampleRate: rate } : {}) }
    this.ctx = new AudioContext(options)
    await this.ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url))
    this.node = new AudioWorkletNode(this.ctx, 'capture', { channelCount: 1, channelCountMode: 'explicit' })
    this.node.port.onmessage = ({ data }) => this.message(data)
    // The node must be connected to the output to keep running; its output is silent.
    this.node.connect(this.ctx.destination)
    this.master = this.ctx.createGain()
    this.master.connect(this.ctx.destination)
    // The microphone to the headphones, so the musician hears themselves. Off until asked for.
    this.monitor = this.ctx.createGain()
    this.monitor.gain.value = 0
    this.monitor.connect(this.ctx.destination)
  }

  setMonitor(on, volume) {
    if (!this.monitor) return
    this.monitor.gain.setTargetAtTime(on ? volume : 0, this.ctx.currentTime, 0.02)
  }

  // How long after a sound is scheduled it is actually heard.
  get outputDelay() {
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)
  }

  async close() {
    this.source?.disconnect()
    this.splitter?.disconnect()
    await this.ctx?.close()
    this.ctx = null
    this.node = null
    this.source = null
    this.splitter = null
    this.monitor = null
    this.ready = null
  }

  get rate() {
    return this.ctx.sampleRate
  }

  get now() {
    return this.ctx.currentTime
  }

  // The AudioContext time matching a performance.now() timestamp.
  contextTimeAt(perfMs) {
    const ts = this.ctx.getOutputTimestamp?.()
    if (!ts?.performanceTime) return this.ctx.currentTime
    return ts.contextTime + (perfMs - ts.performanceTime) / 1000
  }

  message(data) {
    if (data.type === 'level') this.onLevel(data.level)
    else if (data.type === 'samples') {
      if (this.capture?.onSamples) this.capture.onSamples(data.samples)
      else this.capture?.chunks.push(data.samples)
    } else if (data.type === 'done' && data.from === this.capture?.frame) this.capture.resolve()
  }

  // Start capturing at a context time; returns the exact frame the capture starts on. With `onSamples`,
  // samples are handed over as they arrive instead of being kept.
  startCapture(time, { onSamples = null } = {}) {
    // The worklet captures one thing at a time; a second start would take over the first one's samples.
    if (this.capture) throw new Error('Still finishing the last recording.')
    const frame = Math.round(time * this.rate)
    let resolve
    const done = new Promise((r) => (resolve = r))
    this.capture = { frame, chunks: [], done, resolve, onSamples }
    this.node.port.postMessage({ type: 'start', frame })
    return frame
  }

  async stopCapture(time = this.now) {
    const capture = this.capture
    this.node.port.postMessage({ type: 'stop', frame: Math.max(Math.round(time * this.rate), capture.frame + 1) })
    await capture.done
    this.capture = null
    return { frame: capture.frame, chunks: capture.chunks }
  }

  // A metronome click: higher and louder on the first beat of the bar.
  click(time, { accent = false, volume = 0.7 } = {}) {
    const osc = this.ctx.createOscillator()
    const gain = this.ctx.createGain()
    osc.frequency.value = accent ? 1760 : 1320
    gain.gain.setValueAtTime(0, time)
    gain.gain.linearRampToValueAtTime(volume * (accent ? 1 : 0.6), time + 0.001)
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.05)
    osc.connect(gain).connect(this.ctx.destination)
    osc.start(time)
    osc.stop(time + 0.06)
  }

  // A very short, sharp burst used for calibration: its onset is easy to find in a recording.
  pulse(time) {
    const buffer = this.ctx.createBuffer(1, Math.round(this.rate * 0.003), this.rate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < data.length; i++) data[i] = Math.sin((2 * Math.PI * 2000 * i) / this.rate) * 0.9
    const src = this.ctx.createBufferSource()
    src.buffer = buffer
    src.connect(this.ctx.destination)
    src.start(time)
  }
}
