export const CLICKS = 16

// Click times (seconds from the start of the capture), unevenly spaced so an echo or a steady
// background rhythm can't be mistaken for the next click.
export function calibrationTimes(count = CLICKS, random = Math.random) {
  const times = []
  let t = 0.6
  for (let i = 0; i < count; i++) {
    times.push(t)
    t += 0.45 + random() * 0.2
  }
  return times
}

export function judge(result) {
  if (!result.found || result.found < result.clicks * 0.75) {
    return {
      ok: false,
      message:
        "Couldn't hear enough of the clicks. Turn the volume up and hold a headphone right next to the microphone.",
    }
  }
  if (result.spreadMs > 2) {
    return { ok: false, message: 'The delay changed a lot between clicks. Try again in a quieter room.' }
  }
  const consistency = result.spreadMs <= 0.5 ? 'very consistent' : 'consistent'
  return { ok: true, message: `Delay ${result.latencyMs.toFixed(1)} ms, ${consistency} (±${result.spreadMs} ms).` }
}

export function browserName(userAgent) {
  const firefox = userAgent.match(/Firefox\/(\d+)/)
  if (firefox) return `Firefox ${firefox[1]}`
  const chrome = userAgent.match(/Chrome\/(\d+)/)
  if (chrome) return `Chrome ${chrome[1]}`
  return userAgent.slice(0, 60)
}

export function browserFamily(userAgent) {
  if (/Firefox\//.test(userAgent)) return 'firefox'
  if (/Chrome\//.test(userAgent)) return 'chrome'
  return 'other'
}

// The app is made for Chrome (docs/decisions.md, D15 and D22). Firefox's recording delay drifts by several
// milliseconds, so recording and calibration are never offered in other browsers.
export const RECORDING_BROWSER = 'chrome'
export const ONLY_IN_CHROME = 'Recording is only accurate in Chrome. Open this page in Chrome to record.'
export const CHROME_ONLY =
  'takestack is made for Chrome. In other browsers some things may not work, and recording is turned off.'
