const BLOCK = 4096

// Captures microphone samples by their frame number on the AudioContext clock, so a recording can be
// lined up sample-accurately with what was playing.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.from = Infinity
    this.until = Infinity
    this.buffer = new Float32Array(BLOCK)
    this.filled = 0
    this.bufferFrame = 0
    this.level = 0
    this.levelFrames = 0
    this.port.onmessage = ({ data }) => {
      if (data.type === 'start') {
        this.from = data.frame
        this.until = Infinity
      } else if (data.type === 'stop') {
        this.until = Math.max(data.frame, this.from)
      }
    }
  }

  flush() {
    if (this.filled) {
      this.port.postMessage({ type: 'samples', frame: this.bufferFrame, samples: this.buffer.slice(0, this.filled) })
      this.filled = 0
    }
  }

  process(inputs) {
    // With no input yet the block is silent, but frames still count.
    const input = inputs[0][0]
    const n = input?.length ?? 128
    for (let i = 0; i < n; i++) {
      const v = input ? input[i] : 0
      const frame = currentFrame + i
      if (Math.abs(v) > this.level) this.level = Math.abs(v)
      if (frame >= this.from && frame < this.until) {
        if (this.filled === 0) this.bufferFrame = frame
        this.buffer[this.filled++] = v
        if (this.filled === BLOCK) this.flush()
      } else if (frame >= this.until && this.from !== Infinity) {
        this.flush()
        this.port.postMessage({ type: 'done', from: this.from, until: this.until })
        this.from = Infinity
        this.until = Infinity
      }
    }
    this.levelFrames += n
    if (this.levelFrames >= 2048) {
      this.port.postMessage({ type: 'level', level: this.level })
      this.level = 0
      this.levelFrames = 0
    }
    return true
  }
}

registerProcessor('capture', Capture)
