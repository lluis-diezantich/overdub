export function secondsPerBeat(tempo, unit = 4) {
  return (60 / tempo) * (4 / unit)
}

export function barLength({ tempo, timeSignature: [beats, unit] }) {
  return beats * secondsPerBeat(tempo, unit)
}

export function position(seconds, { tempo, timeSignature: [beats, unit] }) {
  const beat = Math.floor(seconds / secondsPerBeat(tempo, unit) + 1e-9)
  return { bar: Math.floor(beat / beats) + 1, beat: (beat % beats) + 1 }
}

export function snapToBeat(seconds, { tempo, timeSignature: [, unit] }) {
  const step = secondsPerBeat(tempo, unit)
  return Math.max(0, Math.round(seconds / step) * step)
}

// Clicks on the timeline between `from` (inclusive) and `to` (exclusive), counting beats from 0.
// Negative times are the count-in before the timeline starts.
export function clickTimes(from, to, project) {
  const step = secondsPerBeat(project.tempo, project.timeSignature[1])
  const beats = project.timeSignature[0]
  const out = []
  for (let i = Math.ceil(from / step - 1e-9); i * step < to - 1e-9; i++) {
    out.push({ time: i * step, accent: ((i % beats) + beats) % beats === 0 })
  }
  return out
}

export function formatTime(seconds) {
  const s = Math.max(0, Math.round(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
