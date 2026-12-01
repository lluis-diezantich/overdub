import { api } from '../../api.js'
import { h, toast } from '../../dom.js'
import { devicePicker } from '../../device-picker.js'
import {
  checkInput,
  checkOutput,
  deviceChoices,
  devicesKey,
  isInterface,
  openChosen,
  outputDevice,
} from '../../devices.js'
import { setIcon } from '../../icons.js'
import { preRollFor, TakeRecorder } from '../../recorder.js'
import { formatTime, secondsPerBeat } from '../../music.js'

// The camera preview, input level, device warnings and the Record button, and making a recording.
export function recordingPanel(ctx) {
  const { state, engine, player, projectId } = ctx
  let stream = null
  let recorder = null
  let blocked = false
  // Hearing the microphone through the speakers would feed back into it.
  let speakers = false
  // Starting or stopping a recording, which R and Space mustn't overlap.
  let busy = false
  // The page was left, perhaps while the camera was still opening.
  let disposed = false
  // The devices in use (from openChosen) and what was found about them.
  let devices = null
  let checks = []
  const picker = devicePicker((what) => (what === 'output' ? changeOutput() : openDevices()))

  const preview = h('video.preview', { muted: true, autoplay: true, playsInline: true })
  const meter = h('div.meter-fill')
  // Device problems: a small icon over the camera preview, with the details on hover or focus.
  const deviceList = h('ul.devices', { id: 'device-warnings', role: 'tooltip' })
  const warningButton = h('button.warning-icon', { 'aria-describedby': 'device-warnings' })
  const deviceStatus = h('div.device-status', { hidden: true }, warningButton, deviceList)
  // Over the camera preview while recording: the beats left before recording starts, then REC and the time.
  const badge = h('div.rec-badge', { hidden: true, role: 'status' })
  const recordButton = h('button.record.icon-button', { onclick: () => toggle(), disabled: true })
  setIcon(recordButton, 'record', 'Record (R)')

  engine.onLevel = (level) => {
    meter.style.width = `${Math.min(100, Math.sqrt(level) * 100)}%`
    meter.classList.toggle('hot', level > 0.9)
  }

  // Open the chosen devices, or again after choosing others.
  async function openDevices() {
    try {
      stream?.getTracks().forEach((t) => t.stop())
      const opened = await openChosen()
      if (disposed) return opened.stream.getTracks().forEach((t) => t.stop())
      devices = opened
      stream = opened.stream
      preview.srcObject = stream
      await engine.open(stream, { channel: devices.input.channel })
      await engine.setOutput(devices.output.id).catch(() => {})
      if (disposed) return engine.close()
      if (!listening) navigator.mediaDevices.addEventListener('devicechange', devicesChanged)
      listening = true
      check()
      picker.show(devices)
    } catch (e) {
      recordButton.disabled = true
      const message =
        e.name === 'NotAllowedError'
          ? 'The camera or microphone is blocked. Allow them in the browser, then reload.'
          : `Couldn't open the camera and microphone: ${e.message}`
      warn([h('li.blocked', message)])
      recordButton.title = message
    }
  }

  let listening = false

  // The notes on the devices in use: problems, calibration, and monitoring.
  function check() {
    const input = checkInput(devices.input.label)
    const output = checkOutput(devices.output.label)
    checks = [input, output]
    blocked = input.level === 'blocked' || output.level === 'blocked'
    speakers = output.level === 'speakers'
    recordButton.disabled = blocked
    recordButton.title = blocked ? checks.find((c) => c.level === 'blocked').message : 'Record (R)'
    updateMonitor()
  }

  function notes() {
    if (!devices) return
    const items = checks.filter((c) => c.level !== 'ok').map((c) => h(`li.${c.level}`, c.message))
    const calibrate = h('a', { href: '#/calibrate' }, 'Calibrate')
    if (!ctx.settings.calibrations?.[devices.key]) {
      const text = ctx.settings.calibration
        ? 'Not calibrated with these devices: new takes may be a little off. '
        : 'Not calibrated: new takes will be a little late. '
      items.push(h('li.unknown', text, calibrate))
    }
    if (state.data.monitor.enabled && isInterface(devices.input.label)) {
      items.push(
        h(
          'li.unknown',
          `${devices.input.label} has its own monitoring (often a "Direct Monitor" knob or button) with no delay: use it and turn the app's Monitor off.`,
        ),
      )
    }
    warn(items)
  }

  // Plugging or unplugging something: the menus follow, and a chosen output that has gone falls back.
  async function devicesChanged() {
    if (!devices) return
    devices.output = await outputDevice(deviceChoices().output)
    await engine.setOutput(devices.output.id).catch(() => {})
    check()
    picker.show(devices)
  }

  async function changeOutput() {
    if (!devices) return
    devices.output = await outputDevice(deviceChoices().output)
    devices.key = devicesKey(devices.input.label, devices.output.label)
    try {
      await engine.setOutput(devices.output.id)
    } catch (e) {
      toast(`Couldn't play through that output: ${e.message}`, 'error')
    }
    check()
  }

  function warn(items) {
    deviceList.replaceChildren(...items)
    deviceStatus.hidden = !items.length
    const level = items.some((li) => li.classList.contains('blocked')) ? 'blocked' : 'unknown'
    deviceStatus.dataset.level = level
    const label =
      level === 'blocked' ? "Can't record: see why" : `${items.length} device note${items.length > 1 ? 's' : ''}`
    setIcon(warningButton, 'warning', label)
  }

  function updateMonitor() {
    const { enabled, volume } = state.data.monitor
    const silent = !stream ? 'devices' : speakers ? 'speakers' : null
    engine.setMonitor(enabled && !silent, volume)
    if (silent !== ctx.monitorSilent) {
      ctx.monitorSilent = silent
      ctx.renderBar()
    }
    notes()
  }

  function unavailable(message) {
    recordButton.title = message
    warn([h('li.unknown', message)])
  }

  async function toggle() {
    if (ctx.recording) return stop()
    if (busy || !stream || blocked) return
    busy = true
    recorder = null
    recordButton.disabled = true
    try {
      if (!state.data.tracks.some((t) => t.id === ctx.selectedTrack)) {
        const track = await state.addTrack()
        if (!track) throw new Error('This project already has 8 tracks.')
        ctx.select(track.id, 'only')
      }
      player.stop()
      const trackId = ctx.selectedTrack
      // With the loop on, recording goes round it and each time round becomes a version of the track.
      const loop = ctx.loop?.active ? { start: ctx.loop.start, end: ctx.loop.end } : null
      const from = loop ? loop.start : player.position
      recorder = new TakeRecorder(engine, stream)
      const { playAt, punchAt, countIn } = await recorder.start(state.data, {
        from,
        loop,
        preRoll: preRollFor(state.data, from),
        // The track being recorded plays during the pre-roll, then goes quiet where the take begins.
        onPlay: (at, playFrom, countIn) =>
          player.play(state.data, playFrom, { at, exclude: trackId, excludeFrom: from, loop, click: true, countIn }),
        register: (details) =>
          api
            .startTake(projectId, { trackId, ...details, devices: devices.key })
            .then((res) => res.takeId)
            .catch((e) => {
              // The server can't take the recording: stop now rather than record something that's lost.
              setTimeout(() => ctx.recording && stop())
              throw e
            }),
        send: (takeId, part, at, blob) => api.appendPart(projectId, takeId, part, at, blob),
      })
      ctx.setRecording({ trackId, playAt, punchAt, from, loop, countIn: countIn > 0 })
      picker.disable(true)
      setIcon(recordButton, 'stop', 'Stop (Space)')
      recordButton.classList.add('on')
    } catch (e) {
      if (!ctx.recording) recorder?.abort()
      toast(e.message, 'error')
    } finally {
      busy = false
      recordButton.disabled = false
    }
  }

  async function stop() {
    if (!ctx.recording) return
    busy = true
    ctx.setRecording(null)
    picker.disable(false)
    setIcon(recordButton, 'record', 'Record (R)')
    recordButton.classList.remove('on')
    recordButton.disabled = true
    try {
      // Everything has been sent while recording; this waits for the last second or so.
      const { takeId, error } = await recorder.stop()
      if (error) toast(`Part of the recording could not be sent (${error.message}); the rest is kept.`, 'error')
      const res = await state.run(async () => {
        const before = state.snapshot()
        const res = await api.finishTake(projectId, takeId)
        state.set(res.project)
        if (res.take.status !== 'error') state.record(before)
        return res
      })
      if (res.take.status === 'error') toast(`The take could not be used: ${res.take.error}`, 'error')
      else ctx.watch(takeId)
    } catch (e) {
      toast(`The take could not be saved: ${e.message}`, 'error')
    } finally {
      busy = false
      recordButton.disabled = blocked
    }
  }

  function showProgress() {
    const recording = ctx.recording
    const left = recording ? recording.punchAt - engine.now : 0
    // Without a count-in, nothing shows until recording starts at the playhead.
    badge.hidden = !recording || (left > 0 && !recording.countIn)
    if (badge.hidden) return
    const beat = secondsPerBeat(state.data.tempo, state.data.timeSignature[1])
    badge.classList.toggle('counting', left > 0)
    const round = recording.loop && Math.floor(-left / (recording.loop.end - recording.loop.start)) + 1
    badge.textContent =
      left > 0 ? String(Math.ceil(left / beat - 1e-6)) : `● REC ${formatTime(-left)}${round ? ` · round ${round}` : ''}`
  }

  return {
    camera: h('div.camera', preview, badge, deviceStatus),
    // The device menus, shown in Settings.
    devicePicker: picker.el,
    showProgress,
    meter,
    recordButton,
    openDevices,
    unavailable,
    updateMonitor,
    toggle,
    stop,
    dispose() {
      disposed = true
      navigator.mediaDevices.removeEventListener('devicechange', devicesChanged)
      stream?.getTracks().forEach((t) => t.stop())
    },
  }
}
