const BLOCKED = /bluetooth|airpods|beats|bose|headset|hands-?free|usb|iphone|continuity|wireless/i
const BUILT_IN = /macbook|built-in|internal|external headphones/i

export function checkInput(label) {
  if (!label) return { level: 'unknown', message: "Can't tell which microphone is in use." }
  if (BLOCKED.test(label)) {
    return { level: 'blocked', message: `"${label}" isn't supported. Use the laptop's built-in microphone.` }
  }
  if (BUILT_IN.test(label)) return { level: 'ok', message: label }
  return { level: 'unknown', message: `"${label}" may not be the built-in microphone.` }
}

export function checkOutput(label) {
  if (!label) return { level: 'unknown', message: 'Make sure wired headphones are plugged into the headphone jack.' }
  if (BLOCKED.test(label)) {
    return { level: 'blocked', message: `"${label}" adds delay. Use wired headphones in the headphone jack.` }
  }
  if (/speaker/i.test(label)) {
    return { level: 'speakers', message: 'Playing through the speakers: earlier takes will leak into the microphone.' }
  }
  if (BUILT_IN.test(label)) return { level: 'ok', message: label }
  return { level: 'unknown', message: `"${label}" may not be the headphone jack.` }
}

export const AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 1,
}

export async function openStream({ video = true } = {}) {
  return navigator.mediaDevices.getUserMedia({
    audio: AUDIO_CONSTRAINTS,
    video: video ? { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } : false,
  })
}

export async function outputLabel() {
  // Firefox doesn't list outputs without asking the user to pick one, so this can be empty.
  const devices = await navigator.mediaDevices.enumerateDevices()
  const outputs = devices.filter((d) => d.kind === 'audiooutput')
  const current = outputs.find((d) => d.deviceId === 'default') ?? outputs[0]
  return current?.label.replace(/^Default - /, '') ?? ''
}
