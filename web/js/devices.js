// Bluetooth and similar wireless devices add a long delay that changes; the iPhone's microphone over
// Continuity too.
const BLOCKED = /bluetooth|airpods|beats|bose|headset|hands-?free|iphone|continuity|wireless/i
const BUILT_IN = /macbook|built-in|internal|external headphones/i
// Sound interfaces: a short, steady delay, which calibration takes care of.
const INTERFACE =
  /usb|scarlett|focusrite|clarett|audient|\bevo\b|\bid\d+\b|motu|presonus|steinberg|\bur\d+|apollo|universal audio|arturia|minifuse|behringer|umc\d+|\brme\b|babyface|ssl \d|native instruments|komplete/i

export function isInterface(label) {
  return Boolean(label) && INTERFACE.test(label) && !BLOCKED.test(label)
}

export function checkInput(label) {
  if (!label) return { level: 'unknown', message: "Can't tell which microphone is in use." }
  if (BLOCKED.test(label)) {
    return { level: 'blocked', message: `"${label}" adds delay. Use the built-in microphone or a sound interface.` }
  }
  if (BUILT_IN.test(label) || isInterface(label)) return { level: 'ok', message: label }
  return { level: 'unknown', message: `"${label}" may not be the built-in microphone or a sound interface.` }
}

export function checkOutput(label) {
  if (!label) return { level: 'unknown', message: 'Make sure wired headphones are plugged in.' }
  if (BLOCKED.test(label)) {
    return {
      level: 'blocked',
      message: `"${label}" adds delay. Use wired headphones in the laptop or the sound interface.`,
    }
  }
  if (/speaker/i.test(label)) {
    return { level: 'speakers', message: 'Playing through the speakers: earlier takes will leak into the microphone.' }
  }
  if (BUILT_IN.test(label) || isInterface(label)) return { level: 'ok', message: label }
  return { level: 'unknown', message: `"${label}" may not be wired headphones.` }
}

// The devices chosen on this laptop (they aren't part of a project): input and output by device id, and
// for each input with several channels, which one to record: '1', '2'… or 'mix'.
const CHOICES_KEY = 'overdub.devices'

export function deviceChoices() {
  try {
    // Kept under the app's old name before it was renamed.
    const stored = localStorage.getItem(CHOICES_KEY) ?? localStorage.getItem('takestack.devices')
    return { input: '', output: '', channels: {}, ...JSON.parse(stored) }
  } catch {
    return { input: '', output: '', channels: {} }
  }
}

export function chooseDevices(change) {
  localStorage.setItem(CHOICES_KEY, JSON.stringify({ ...deviceChoices(), ...change }))
}

// Which channel of a `count`-channel input to record: as chosen, or the first of an interface (where each
// input is a socket of its own) and both mixed of anything else.
export function channelFor(choices, deviceId, count, label) {
  if (count < 2) return 'mix'
  const chosen = choices.channels[deviceId]
  if (chosen === 'mix' || Number(chosen) <= count) return chosen
  return isInterface(label) ? '1' : 'mix'
}

// What a calibration is kept under: the pair of devices, by name, since their ids can change.
export function devicesKey(inputLabel, outputLabel) {
  return `${inputLabel || 'Default input'} | ${outputLabel || 'Default output'}`
}

export const AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  // Both channels of a two-input interface, to pick from; a mono microphone gives one.
  channelCount: { ideal: 2 },
}

export async function openStream({ video = true, inputId = '' } = {}) {
  const audio = { ...AUDIO_CONSTRAINTS, ...(inputId ? { deviceId: { exact: inputId } } : {}) }
  const open = (constraints) =>
    navigator.mediaDevices.getUserMedia({
      audio: constraints,
      video: video ? { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } : false,
    })
  try {
    return await open(audio)
  } catch (e) {
    // The chosen input has gone (unplugged): use the default one.
    if (inputId && e.name === 'OverconstrainedError') return open(AUDIO_CONSTRAINTS)
    throw e
  }
}

export async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices()
  const named = (kind) => devices.filter((d) => d.kind === kind && d.deviceId !== 'communications')
  return { inputs: named('audioinput'), outputs: named('audiooutput') }
}

// The output in use: the chosen one if it's still there, otherwise the system's default.
export async function outputDevice(outputId = '') {
  const { outputs } = await listDevices()
  const device =
    outputs.find((d) => d.deviceId === outputId) ?? outputs.find((d) => d.deviceId === 'default') ?? outputs[0]
  // Can be empty if the browser doesn't name its outputs.
  return { id: device && device.deviceId !== 'default' ? device.deviceId : '', label: cleanLabel(device?.label) }
}

export const cleanLabel = (label) => (label ?? '').replace(/^Default - /, '')

// Open the chosen input (and the camera, with `video`) and find the chosen output: what's in use, with
// the channel to record and the name its calibration is kept under.
export async function openChosen({ video = true } = {}) {
  const choices = deviceChoices()
  const stream = await openStream({ video, inputId: choices.input })
  const track = stream.getAudioTracks()[0]
  const settings = track?.getSettings() ?? {}
  const channels = settings.channelCount ?? 1
  const input = { id: settings.deviceId ?? '', label: track?.label ?? '', channels }
  input.channel = channelFor(choices, input.id, channels, input.label)
  const output = await outputDevice(choices.output)
  return { stream, input, output, key: devicesKey(input.label, output.label) }
}
