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
