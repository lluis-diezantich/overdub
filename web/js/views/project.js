import { api } from '../api.js'
import { h, toast } from '../dom.js'
import { checkInput, checkOutput, openStream, outputLabel } from '../devices.js'
import { Engine } from '../engine.js'
import { formatTime } from '../music.js'
import { browserFamily, ONLY_IN_CHROME, RECORDING_BROWSER } from '../calibration.js'
import { newTrack, ProjectState } from '../project-state.js'
import { TakeRecorder } from '../recorder.js'

const SIGNATURES = ['2/4', '3/4', '4/4', '5/4', '6/8', '7/8', '12/8']

export async function projectView(root, projectId) {
  const settings = await api.settings()
  const state = new ProjectState(await api.openProject(projectId), () => render())
  const engine = new Engine()
  const watching = new Set()
  let stream = null
  let recorder = null
  let recording = null
  let selectedTrack = state.data.tracks[0]?.id ?? null
  let timer = null

  const preview = h('video.preview', { muted: true, autoplay: true, playsInline: true })
  const meter = h('div.meter-fill')
  const deviceList = h('ul.devices')
  const recordButton = h('button.big.record', { onclick: () => toggleRecording(), disabled: true }, 'Record')
  const clock = h('span.clock', '0:00')
  const tracksEl = h('div.tracks')
  const settingsEl = h('div.settings')
  let blocked = false

  engine.onLevel = (level) => {
    meter.style.width = `${Math.min(100, Math.sqrt(level) * 100)}%`
    meter.classList.toggle('hot', level > 0.9)
  }

  async function openDevices() {
    try {
      stream = await openStream()
      preview.srcObject = stream
      await engine.open(stream)
      const input = checkInput(stream.getAudioTracks()[0]?.label)
      const output = checkOutput(await outputLabel())
      blocked = input.level === 'blocked' || output.level === 'blocked'
      deviceList.replaceChildren(
        ...[input, output].filter((c) => c.level !== 'ok').map((c) => h(`li.${c.level}`, c.message)),
      )
      if (!settings.calibration[browserFamily(navigator.userAgent)]) {
        deviceList.append(
          h(
            'li.unknown',
            'Not calibrated: new takes will be a little late. ',
            h('a', { href: '#/calibrate' }, 'Calibrate'),
          ),
        )
      }
      recordButton.disabled = blocked
    } catch (e) {
      recordButton.disabled = true
      const message =
        e.name === 'NotAllowedError'
          ? 'The camera or microphone is blocked. Allow them in the browser, then reload.'
          : `Couldn't open the camera and microphone: ${e.message}`
      deviceList.replaceChildren(h('li.blocked', message))
    }
  }

  async function toggleRecording() {
    if (recording) return stopRecording()
    if (!stream || blocked) return
    recordButton.disabled = true
    try {
      if (!state.data.tracks.some((t) => t.id === selectedTrack)) {
        const track = newTrack(state.data.tracks)
        if (track.gridSlot < 0) throw new Error('This project already has 8 tracks.')
        await state.change((p) => p.tracks.push(track))
        selectedTrack = track.id
      }
      recorder = new TakeRecorder(engine, stream)
      const { playAt } = await recorder.start(state.data)
      recording = { trackId: selectedTrack, playAt }
      recordButton.textContent = 'Stop'
      recordButton.classList.add('on')
      timer = setInterval(() => (clock.textContent = formatTime(Math.max(0, engine.now - playAt))), 200)
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      recordButton.disabled = false
    }
  }

  async function stopRecording() {
    const { trackId } = recording
    recording = null
    clearInterval(timer)
    recordButton.textContent = 'Record'
    recordButton.classList.remove('on')
    recordButton.disabled = true
    try {
      const take = await recorder.stop()
      const takeId = await state.run(async () => {
        const res = await api.newTake(projectId, {
          trackId,
          recordStart: take.recordStart,
          recordFrom: take.recordFrom,
          mediaStart: take.mediaStart,
          hasVideo: take.hasVideo,
          browser: browserFamily(navigator.userAgent),
        })
        state.set(res.project)
        return res.takeId
      })
      recordButton.disabled = false
      await api.upload(projectId, takeId, 'capture', take.capture)
      await api.upload(projectId, takeId, 'recording', take.media)
      watch(takeId)
    } catch (e) {
      toast(`The take could not be saved: ${e.message}`, 'error')
    } finally {
      recordButton.disabled = blocked
    }
  }

  function watch(takeId) {
    if (watching.has(takeId)) return
    watching.add(takeId)
    const poll = async () => {
      if (!watching.has(takeId)) return
      try {
        const info = await api.take(projectId, takeId)
        state.setTakeInfo(takeId, info)
        if (info.status === 'ready' || info.status === 'error') return watching.delete(takeId)
      } catch {
        return watching.delete(takeId)
      }
      setTimeout(poll, 1000)
    }
    poll()
  }

  const edit = (mutate) => state.change(mutate).catch((e) => toast(e.message, 'error'))

  function renderSettings() {
    const p = state.data
    const field = (label, input) => h('label', h('span', label), input)
    settingsEl.replaceChildren(
      field('Name', h('input', { value: p.name, onchange: (e) => edit((d) => (d.name = e.target.value)) })),
      field(
        'Tempo',
        h('input', {
          type: 'number',
          min: 20,
          max: 300,
          value: p.tempo,
          onchange: (e) => edit((d) => (d.tempo = Number(e.target.value))),
        }),
      ),
      field(
        'Time',
        h(
          'select',
          { onchange: (e) => edit((d) => (d.timeSignature = e.target.value.split('/').map(Number))) },
          SIGNATURES.map((s) => h('option', { value: s, selected: s === p.timeSignature.join('/') }, s)),
        ),
      ),
      field(
        'Click',
        h('input', {
          type: 'checkbox',
          checked: p.click.enabled,
          onchange: (e) => edit((d) => (d.click.enabled = e.target.checked)),
        }),
      ),
      field(
        'Click volume',
        h('input', {
          type: 'range',
          min: 0,
          max: 1,
          step: 0.05,
          value: p.click.volume,
          onchange: (e) => edit((d) => (d.click.volume = Number(e.target.value))),
        }),
      ),
      field(
        'Count-in',
        h('input', {
          type: 'checkbox',
          checked: p.click.countIn,
          onchange: (e) => edit((d) => (d.click.countIn = e.target.checked)),
        }),
      ),
      field(
        'Delay fine-tune (ms)',
        h('input', {
          type: 'number',
          min: -200,
          max: 200,
          step: 1,
          value: p.latencyAdjustMs,
          onchange: (e) => edit((d) => (d.latencyAdjustMs = Number(e.target.value))),
        }),
      ),
    )
  }

  function renderTracks() {
    const p = state.data
    tracksEl.replaceChildren(
      ...p.tracks.map((track) => {
        const active = track.takes.find((k) => k.id === track.activeTakeId)
        const info = active?.info
        return h(
          `div.track${track.id === selectedTrack ? '.selected' : ''}`,
          { onclick: () => ((selectedTrack = track.id), renderTracks()) },
          h('input.track-name', {
            value: track.name,
            onchange: (e) => edit((d) => (d.tracks.find((t) => t.id === track.id).name = e.target.value)),
          }),
          track.takes.length > 1 &&
            h(
              'select',
              { onchange: (e) => edit((d) => (d.tracks.find((t) => t.id === track.id).activeTakeId = e.target.value)) },
              track.takes.map((k, i) =>
                h('option', { value: k.id, selected: k.id === track.activeTakeId }, `Take ${i + 1}`),
              ),
            ),
          h('span.take-status', info ? statusText(info) : 'Empty'),
          info?.status === 'ready' && takePreview(active),
        )
      }),
      h('button', { onclick: () => addTrack() }, '+ Add track'),
    )
  }

  function statusText(info) {
    if (info.status === 'ready')
      return `${formatTime(info.duration)}${info.videoSync === 'estimated' ? ' (video sync estimated)' : ''}`
    if (info.status === 'error') return `Problem: ${info.error}`
    return info.status === 'uploading' ? 'Uploading…' : 'Converting…'
  }

  function takePreview(take) {
    const url = (kind) => api.takeUrl(projectId, take.id, kind)
    return h(
      'div.take-preview',
      take.info.hasVideo && h('video', { src: url('video'), controls: true, muted: true, preload: 'metadata' }),
      h('audio', { src: url('audio'), controls: true, preload: 'none' }),
    )
  }

  async function addTrack() {
    const track = newTrack(state.data.tracks)
    if (track.gridSlot < 0) return toast('A project can have up to 8 tracks.', 'error')
    await edit((d) => d.tracks.push(track))
    selectedTrack = track.id
    renderTracks()
  }

  function render() {
    renderSettings()
    renderTracks()
  }

  function onKey(e) {
    if (e.target.closest('input, select, textarea')) return
    if (e.key === 'r' && !recording && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      toggleRecording()
    } else if (e.key === ' ' && recording) {
      e.preventDefault()
      stopRecording()
    }
  }

  root.replaceChildren(
    h(
      'section.project',
      h('header.bar', h('a.link', { href: '#/' }, '← Projects'), h('h1', state.data.name)),
      settingsEl,
      h(
        'div.stage',
        h('div.camera', preview, h('div.meter', meter), deviceList),
        h('div.transport', recordButton, clock, h('p.hint', 'R to record, Space to stop')),
      ),
      tracksEl,
    ),
  )
  render()
  document.addEventListener('keydown', onKey)
  for (const track of state.data.tracks)
    for (const take of track.takes) if (['uploading', 'processing'].includes(take.info?.status)) watch(take.id)
  if (browserFamily(navigator.userAgent) === RECORDING_BROWSER) openDevices()
  else {
    recordButton.title = ONLY_IN_CHROME
    deviceList.replaceChildren(h('li.unknown', ONLY_IN_CHROME))
  }

  return () => {
    document.removeEventListener('keydown', onKey)
    watching.clear()
    clearInterval(timer)
    recorder?.metronome?.stop()
    stream?.getTracks().forEach((t) => t.stop())
    engine.close()
  }
}
