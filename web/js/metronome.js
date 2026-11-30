import { clickTimes } from './music.js'

const LOOKAHEAD = 0.25
const INTERVAL_MS = 25

// Schedules clicks a little ahead of time. `toContext(t)` maps a timeline time to an AudioContext time.
export class Metronome {
  constructor(engine, project, toContext, { from, until = Infinity, accentFirst = true }) {
    this.engine = engine
    this.project = project
    this.toContext = toContext
    this.next = from
    this.until = until
    this.accentFirst = accentFirst
    this.timer = setInterval(() => this.schedule(), INTERVAL_MS)
    this.schedule()
  }

  schedule() {
    const ctxNow = this.engine.now
    let horizon = this.next
    while (this.toContext(horizon) < ctxNow + LOOKAHEAD) horizon += 0.05
    horizon = Math.min(horizon, this.until)
    for (const click of clickTimes(this.next, horizon, this.project)) {
      const at = this.toContext(click.time)
      if (at >= ctxNow) this.engine.click(at, { accent: click.accent, volume: this.project.click.volume })
    }
    this.next = horizon
    if (horizon >= this.until) this.stop()
  }

  stop() {
    clearInterval(this.timer)
  }
}
