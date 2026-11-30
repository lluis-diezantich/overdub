const RETRIES = 8
const MAX_WAIT_MS = 5000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Sends a file that grows while it's being made (a recording) to the server in order, a piece at a
// time. `send(at, blob)` uploads `blob` to go at byte `at`. Pieces are gathered until there are at
// least `minBytes`, so there aren't too many requests. A failed piece is retried for a while; the server
// ignores pieces it already has, so retrying is always safe.
export class StreamUpload {
  constructor(send, { minBytes = 0, wait = sleep } = {}) {
    this.send = send
    this.minBytes = minBytes
    this.wait = wait
    this.offset = 0
    this.pending = []
    this.pendingBytes = 0
    this.chain = Promise.resolve()
    this.error = null
  }

  push(data) {
    const size = data.size ?? data.byteLength
    if (!size) return
    this.pending.push(data)
    this.pendingBytes += size
    if (this.pendingBytes >= this.minBytes) this.flush()
  }

  flush() {
    if (!this.pending.length) return this.chain
    const blob = new Blob(this.pending)
    this.pending = []
    this.pendingBytes = 0
    const at = this.offset
    this.offset += blob.size
    this.chain = this.chain.then(() => this.deliver(at, blob))
    return this.chain
  }

  async deliver(at, blob) {
    if (this.error) return
    for (let attempt = 0; ; attempt++) {
      try {
        await this.send(at, blob)
        return
      } catch (e) {
        // The server already has this piece (an earlier try got through without us hearing back).
        if (e.status === 409 && e.data?.size >= at + blob.size) return
        if (e.status === 400 || e.status === 409 || attempt >= RETRIES) {
          this.error = e
          return
        }
        await this.wait(Math.min(MAX_WAIT_MS, 250 * 2 ** attempt))
      }
    }
  }

  // Send what's left and wait for everything to arrive. Throws if part of the file couldn't be sent.
  async finish() {
    await this.flush()
    if (this.error) throw this.error
  }
}
