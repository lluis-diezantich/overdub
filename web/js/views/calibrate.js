import { api } from '../api.js'
import { h, formatDate, toast } from '../dom.js'
import {
  browserFamily,
  browserName,
  calibrationTimes,
  judge,
  ONLY_IN_CHROME,
  RECORDING_BROWSER,
} from '../calibration.js'
import { devicePicker } from '../device-picker.js'
import { checkInput, checkOutput, openChosen } from '../devices.js'
import { Engine } from '../engine.js'
import { encodeWav } from '../wav.js'

export async function calibrateView(root) {
  const settings = await api.settings()
  const family = browserFamily(navigator.userAgent)
  const name = browserName(navigator.userAgent)
  const engine = new Engine()
  let stream = null
  // The devices opened for measuring (from openChosen); a delay is kept for each pair.
  let opened = null
  const status = h('p.status')
  const result = h('div.result')
  const devices = h('ul.devices')
  const history = h('ol.history')
  const startButton = h('button.big.primary', { onclick: () => run(), disabled: family !== RECORDING_BROWSER }, 'Start')

  const current = h('p')
  function showSaved() {
    const saved = opened ? settings.calibrations[opened.key] : settings.calibration
    const which = opened
      ? ` for ${opened.input.label || 'this input'} with ${opened.output.label || 'this output'}`
      : ''
    current.textContent = saved
      ? `Saved delay${which}: ${(saved.seconds * 1000).toFixed(1)} ms (${saved.browser}, measured ${formatDate(saved.measured)}).`
      : `Not calibrated${which} yet: new takes will be a little late.`
  }
  showSaved()
  // Other devices are measured from scratch: they're opened on the next Start.
  const picker = devicePicker(() => {
    stream?.getTracks().forEach((t) => t.stop())
    stream = null
    opened = null
    devices.replaceChildren()
    showSaved()
  })
  picker.show(null)

  // Measuring with a device that adds its own delay would give a wrong result.
  let blocked = false
  // The page was left, perhaps while the microphone was still opening.
  let disposed = false

  async function run() {
    startButton.disabled = true
    result.replaceChildren()
    try {
      if (!stream) {
        const found = await openChosen({ video: false })
        if (disposed) return found.stream.getTracks().forEach((t) => t.stop())
        opened = found
        stream = found.stream
        await engine.open(stream, { channel: found.input.channel })
        await engine.setOutput(found.output.id).catch(() => {})
        if (disposed) return engine.close()
        const input = checkInput(found.input.label)
        const output = checkOutput(found.output.label)
        devices.replaceChildren(...[input, output].map((c) => h(`li.${c.level}`, c.message)))
        blocked = input.level === 'blocked' || output.level === 'blocked'
        picker.show(found)
        showSaved()
      }
      if (blocked) {
        status.textContent = 'Choose other devices above: these add a delay that changes.'
        return
      }
      status.textContent = 'Listening… keep quiet until the clicks stop.'
      const times = calibrationTimes()
      const frame = engine.startCapture(engine.now + 0.2)
      const start = frame / engine.rate
      for (const t of times) engine.pulse(start + t)
      const end = start + times.at(-1) + 0.6
      await new Promise((resolve) => setTimeout(resolve, (end - engine.now) * 1000))
      const { chunks } = await engine.stopCapture(end)
      status.textContent = 'Measuring…'
      const measured = await api.calibrate(times, encodeWav(chunks, engine.rate))
      const verdict = judge(measured)
      status.textContent = verdict.message
      history.append(h('li', historyLine(measured)))
      if (verdict.ok) result.append(h('button.big', { onclick: () => save(measured) }, 'Use this delay'))
      result.append(h('p.meta', `Found ${measured.found} of ${measured.clicks} clicks.`))
    } catch (e) {
      status.textContent =
        e.name === 'NotAllowedError' ? 'The microphone is blocked. Allow it in the browser.' : e.message
    } finally {
      startButton.disabled = false
      startButton.textContent = 'Try again'
    }
  }

  function historyLine(m) {
    const delay = m.latencyMs == null ? 'no result' : `${m.latencyMs.toFixed(1)} ms ±${m.spreadMs}`
    return `${delay}, ${m.found} of ${m.clicks} clicks`
  }

  async function save(measured) {
    await api.saveCalibration({
      seconds: measured.latencyMs / 1000,
      spreadMs: measured.spreadMs,
      clicks: measured.found,
      browser: name,
      measured: new Date().toISOString(),
      devices: opened.key,
    })
    toast(`Saved. New takes will be shifted by this delay.`)
    location.hash = '#/'
  }

  root.replaceChildren(
    h(
      'section.calibrate',
      h('header.bar', h('a.link', { href: '#/' }, '← Projects'), h('h1', 'Calibrate delay')),
      current,
      family !== RECORDING_BROWSER && h('p.status', ONLY_IN_CHROME),
      h(
        'ol.steps',
        h(
          'li',
          'Plug wired headphones into the laptop, or into the sound interface if you record with one, and set the volume fairly loud.',
        ),
        h('li', 'Choose the input and output you record with: ', picker.el),
        h(
          'li',
          'Hold one headphone right next to the microphone (on a laptop: near the camera, or by the keyboard on some models).',
        ),
        h('li', 'Press Start and keep quiet while the clicks play (about 10 seconds).'),
      ),
      devices,
      startButton,
      status,
      result,
      h('h2', 'Runs on this page'),
      history,
    ),
  )
  return () => {
    disposed = true
    stream?.getTracks().forEach((t) => t.stop())
    engine.close()
  }
}
