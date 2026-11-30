import { api } from '../api.js'
import { h, toast } from '../dom.js'
import { checkInput, checkOutput, openStream, outputLabel } from '../devices.js'
import { Engine } from '../engine.js'
import { formatTime, position as barBeat } from '../music.js'
import { activeTake, clipLength, pieces, projectLength, sourceTake } from '../playback.js'
import { Player } from '../player.js'
import { VideoGrid } from '../video-grid.js'
import { COLORS, TimelineView } from '../timeline-view.js'
import { knob } from '../knob.js'
import { icon, setIcon } from '../icons.js'
import { ExportPanel } from '../export-panel.js'
import { showMenu } from '../menu.js'
import { clipIndexAt, joinNext, nextInTake, removeClip, restoreWhole, sortClips, splitClip } from '../edits.js'
import { snapToBeat } from '../music.js'
import { browserFamily, ONLY_IN_CHROME, RECORDING_BROWSER } from '../calibration.js'
import { newTrack, ProjectState } from '../project-state.js'
import { TakeRecorder } from '../recorder.js'

const SIGNATURES = ['2/4', '3/4', '4/4', '5/4', '6/8', '7/8', '12/8']
const IMPORT_TYPES = /\.(mp3|wav|m4a|flac)$/i
const TIMING_WARNING =
  "Recorded takes won't move or stretch to the new tempo: they stay at the same time, so they may no longer line up with the bars and the click. Change it anyway?"

export async function projectView(root, projectId) {
  const settings = await api.settings()
  const state = new ProjectState(await api.openProject(projectId), () => render())
  const engine = new Engine()
  const watching = new Set()
  let stream = null
  let recorder = null
  let recording = null
  // Recording goes to `selectedTrack`, the track clicked last; Shift+click selects more for editing together.
  let selectedTrack = state.data.tracks[0]?.id ?? null
  let selectedTracks = new Set(selectedTrack ? [selectedTrack] : [])
  let frame = null
  const player = new Player(engine, (takeId) => api.takeUrl(projectId, takeId, 'audio'))
  const grid = new VideoGrid((takeId) => api.takeUrl(projectId, takeId, 'video'))
  const volumeOverrides = {}
  let loop = null
  let settingsOpen = false
  // The project name, edited where it's shown.
  const title = h('input.title', {
    value: state.data.name,
    'aria-label': 'Project name',
    spellcheck: false,
    onkeydown: (e) => {
      if (e.key === 'Enter') e.target.blur()
      if (e.key === 'Escape') {
        e.target.value = state.data.name
        e.target.blur()
      }
    },
    onchange: (e) => {
      if (e.target.value.trim()) edit((d) => (d.name = e.target.value))
      else e.target.value = state.data.name
    },
  })

  const preview = h('video.preview', { muted: true, autoplay: true, playsInline: true })
  const meter = h('div.meter-fill')
  const deviceList = h('ul.devices')
  const recordButton = h('button.record.icon-button', { onclick: () => toggleRecording(), disabled: true })
  setIcon(recordButton, 'record', 'Record (R)')
  const clock = h('span.clock', '0:00')
  const where = h('span.where')
  const playButton = h('button.icon-button', { onclick: () => togglePlay() })
  setIcon(playButton, 'play', 'Play (Space)')
  const tracksEl = h('div.heads')
  // A slim strip under the last track for adding one, or importing audio as one.
  const addButton = h('button.icon-button.sleeve-button', { onclick: () => addTrack() })
  setIcon(addButton, 'add', 'Add track')
  const importButton = h(
    'label.icon-button.sleeve-button',
    {
      role: 'button',
      tabindex: 0,
      onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), e.currentTarget.click()),
    },
    icon('import'),
    h('input', {
      type: 'file',
      accept: '.mp3,.wav,.m4a,.flac,audio/*',
      multiple: true,
      hidden: true,
      onchange: (e) => {
        importFiles([...e.target.files])
        e.target.value = ''
      },
    }),
  )
  importButton.setAttribute('aria-label', 'Import audio (MP3, WAV, M4A, FLAC)')
  importButton.title = 'Import audio (MP3, WAV, M4A, FLAC)'
  const sleeve = h('div.track-sleeve', addButton, importButton)
  const exportPanel = new ExportPanel(projectId, () => state.data)
  exportPanel.el.hidden = true
  const showExport = (open) => {
    exportPanel.el.hidden = !open
    exportButton.setAttribute('aria-expanded', String(open))
    exportButton.classList.toggle('on', open)
  }
  const exportButton = h('button.icon-button', {
    'aria-expanded': 'false',
    onclick: () => showExport(exportPanel.el.hidden),
  })
  setIcon(exportButton, 'export', 'Export')
  // Next to Settings, opening below it; kept across re-renders of the settings row so an export in
  // progress keeps showing.
  const exportMenu = h('div.export-menu', exportButton, exportPanel.el)
  const closeExport = (e) => {
    if (!exportPanel.el.hidden && !exportMenu.contains(e.target)) showExport(false)
  }
  document.addEventListener('pointerdown', closeExport)
  const timeline = new TimelineView({
    project: () => state.data,
    position: () => player.heardPosition(),
    recording: () => recording && { trackId: recording.trackId, from: recording.from },
    selected: () => selectedTracks,
    loop: () => loop,
    onLoop: (next) => setLoop({ ...next, active: true }),
    onLoopToggle: () => toggleLoop(),
    onLoopRemove: () => setLoop(null),
    onMenu: (target) => openMenu(target),
    peaksUrl: (takeId) => api.takeUrl(projectId, takeId, 'peaks'),
    onSeek: (t) => seek(t),
    onRedraw: () => wake(),
    onSelect: (trackId, mode) => select(trackId, mode),
    onClips: (changes) => moveClips(changes),
  })
  timeline.canvas.dataset.loop = 'none'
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
    queueMicrotask(wake)
    if (recording) return stopRecording()
    if (!stream || blocked) return
    recordButton.disabled = true
    try {
      if (!state.data.tracks.some((t) => t.id === selectedTrack)) {
        const track = newTrack(state.data.tracks)
        if (track.gridSlot < 0) throw new Error('This project already has 8 tracks.')
        await state.change((p) => p.tracks.push(track))
        selectedTrack = track.id
        selectedTracks = new Set([track.id])
      }
      player.stop()
      const trackId = selectedTrack
      const from = player.position
      recorder = new TakeRecorder(engine, stream)
      const { playAt } = await recorder.start(state.data, {
        from,
        onPlay: (at, from) => player.play(state.data, from, { at, exclude: trackId }),
        register: (details) =>
          api
            .startTake(projectId, { trackId, browser: browserFamily(navigator.userAgent), ...details })
            .then((res) => res.takeId)
            .catch((e) => {
              // The server can't take the recording: stop now rather than record something that's lost.
              setTimeout(() => recording && stopRecording())
              throw e
            }),
        send: (takeId, part, at, blob) => api.appendPart(projectId, takeId, part, at, blob),
      })
      recording = { trackId, playAt, from }
      wake()
      grid.render(state.data, trackId)
      setIcon(recordButton, 'stop', 'Stop (Space)')
      recordButton.classList.add('on')
      playButton.disabled = true
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      recordButton.disabled = false
    }
  }

  async function stopRecording() {
    queueMicrotask(wake)
    recording = null
    const startedFrom = player.playing?.from ?? player.position
    player.stop()
    player.seek(startedFrom)
    playButton.disabled = false
    grid.render(state.data)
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
        if (res.take.status !== 'error') state.history.record(before)
        return res
      })
      if (res.take.status === 'error') toast(`The take could not be used: ${res.take.error}`, 'error')
      else watch(takeId)
    } catch (e) {
      toast(`The take could not be saved: ${e.message}`, 'error')
    } finally {
      recordButton.disabled = blocked
    }
  }

  async function togglePlay() {
    queueMicrotask(wake)
    if (recording) return
    if (player.isPlaying) {
      player.stop()
      grid.pause()
    } else {
      await engine.ensure()
      if (loop?.active && (player.position < loop.start || player.position >= loop.end)) player.seek(loop.start)
      else if (player.position >= projectLength(state.data)) player.seek(0)
      player.play(state.data, player.position, playOptions())
    }
    setIcon(playButton, player.isPlaying ? 'pause' : 'play', player.isPlaying ? 'Pause (Space)' : 'Play (Space)')
    wake()
  }

  function seek(t) {
    queueMicrotask(wake)
    if (recording) return
    const wasPlaying = player.isPlaying
    player.stop()
    player.seek(t)
    if (wasPlaying) player.play(state.data, t, playOptions())
  }

  async function step(direction) {
    if (recording) return
    try {
      const done = await state.step(direction)
      if (!done) toast(direction === 'undo' ? 'Nothing to undo' : 'Nothing to redo')
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  function editClips(trackId, takeId, change) {
    return edit((d) => {
      const track = d.tracks.find((t) => t.id === trackId)
      const take = track?.takes.find((k) => k.id === takeId)
      if (!take) return
      const before = new Set(take.clips.map((c) => c.take).filter(Boolean))
      take.clips = sortClips(change(take.clips))
      dropUnused(track, before)
    })
  }

  // Recordings added to a take whose last piece was just removed go too, rather than turning up as takes.
  function dropUnused(track, ids) {
    track.takes = track.takes.filter((k) => !ids.has(k.id) || usedBy(track, k.id))
  }

  // 'only' selects just this track, 'add' adds it, 'toggle' adds or removes it; with no mode, a track
  // that's already selected keeps the selection as it is.
  function select(trackId, mode) {
    queueMicrotask(wake)
    if (mode === 'toggle' && selectedTracks.has(trackId)) {
      selectedTracks.delete(trackId)
      if (selectedTrack === trackId) selectedTrack = [...selectedTracks].at(-1) ?? null
    } else {
      if (mode === 'only' || (!mode && !selectedTracks.has(trackId))) selectedTracks = new Set()
      selectedTracks.add(trackId)
      selectedTrack = trackId
    }
    renderTracks()
  }

  // The tracks an edit on `track` applies to: all selected ones if it's one of them.
  function targets(track) {
    return selectedTracks.has(track.id) ? [...selectedTracks] : [track.id]
  }

  const durationIn = (track, take) => (c) => sourceTake(track, take, c)?.info?.duration ?? null

  // Edits queue up behind any save in progress, so work out which pieces to change when the edit runs.
  function splitAtPlayhead() {
    const at = player.heardPosition()
    const splittable = (track) => {
      const take = activeTake(track)
      const duration = take && durationIn(track, take)
      const index = take ? clipIndexAt(take.clips, duration, at) : -1
      return index >= 0 && duration(take.clips[index]) != null
    }
    const ids = [...selectedTracks].filter((id) => splittable(state.data.tracks.find((t) => t.id === id) ?? {}))
    if (!ids.length) return toast('Put the playhead over a take on a selected track to split it.')
    edit((d) => {
      for (const id of ids) {
        const track = state.data.tracks.find((t) => t.id === id)
        const take = d.tracks.find((t) => t.id === id)?.takes.find((k) => k.id === track?.activeTakeId)
        if (!take) continue
        const duration = durationIn(track, activeTake(track))
        take.clips = splitClip(take.clips, clipIndexAt(take.clips, duration, at), at, duration) ?? take.clips
      }
    })
  }

  function deletePicked() {
    const picks = timeline.livePicks()
    if (!picks.length) return toast('Click a piece of a take first (Shift+click for more), then press Delete.')
    timeline.picks = []
    edit((d) => {
      for (const { trackId, takeId, clip } of picks) {
        const track = d.tracks.find((t) => t.id === trackId)
        const take = track?.takes.find((k) => k.id === takeId)
        if (!take) continue
        const key = JSON.stringify(clip)
        const before = new Set(take.clips.map((c) => c.take).filter(Boolean))
        take.clips = take.clips.filter((c) => JSON.stringify(c) !== key)
        // The last piece goes: the take goes with it.
        if (!take.clips.length) {
          take.clips = [clip]
          dropTake(track, takeId)
        } else dropUnused(track, before)
      }
    })
  }

  // Pieces dragged on the timeline, found again by what they were when the edit runs.
  function moveClips(changes) {
    edit((d) => {
      for (const { trackId, takeId, clip, to } of changes) {
        const take = d.tracks.find((t) => t.id === trackId)?.takes.find((k) => k.id === takeId)
        const key = JSON.stringify(clip)
        const i = take ? take.clips.findIndex((c) => JSON.stringify(c) === key) : -1
        if (i >= 0) take.clips[i] = to
      }
      for (const { trackId, takeId } of changes) {
        const take = d.tracks.find((t) => t.id === trackId)?.takes.find((k) => k.id === takeId)
        if (take) take.clips = sortClips(take.clips)
      }
    })
  }

  function openMenu(target) {
    if (recording) return
    if (target.kind === 'ruler') {
      return showMenu(target.event, [
        { label: loop?.active ? 'Turn loop off' : 'Turn loop on', disabled: !loop, action: () => toggleLoop() },
        { label: 'Remove loop', disabled: !loop, action: () => setLoop(null) },
      ])
    }
    const { trackId, take, index, time, event } = target
    const track = state.data.tracks.find((t) => t.id === trackId)
    const duration = (c) => sourceTake(track, take, c)?.info?.duration ?? null
    const at = event.altKey ? time : snapToBeat(time, state.data)
    const splitAt = clipIndexAt(take.clips, duration, at) === index ? at : time
    const split = duration(take.clips[index]) != null ? splitClip(take.clips, index, splitAt, duration) : null
    const single = take.clips.length === 1
    const whole = restoreWhole(take.clips, take.info?.placement)
    showMenu(event, [
      { label: 'Split here', disabled: !split, action: () => editClips(trackId, take.id, () => split) },
      single
        ? { label: 'Delete take', action: () => deleteTake(track) }
        : { label: 'Delete this piece', action: () => editClips(trackId, take.id, (c) => removeClip(c, index)) },
      {
        label: 'Join with next piece',
        disabled: nextInTake(take.clips, index) < 0,
        action: () => editClips(trackId, take.id, (c) => joinNext(c, index, duration)),
      },
      {
        label: 'Restore whole take',
        disabled: JSON.stringify(whole) === JSON.stringify(take.clips),
        action: () => editClips(trackId, take.id, () => whole),
      },
    ])
  }

  function setLoop(next) {
    queueMicrotask(wake)
    loop = next
    // The loop is drawn on the ruler; this is for tests and assistive tech.
    timeline.canvas.dataset.loop = loop ? (loop.active ? 'on' : 'off') : 'none'
    if (player.isPlaying && !recording) {
      const pos = player.currentPosition()
      player.play(state.data, loop?.active && (pos < loop.start || pos >= loop.end) ? loop.start : pos, playOptions())
    }
  }

  function toggleLoop() {
    if (loop) setLoop({ ...loop, active: !loop.active })
  }

  function playOptions() {
    return { loop: loop?.active ? loop : null }
  }

  // Recordings added to a take are kept as takes of their own that only that take uses.
  function versions(track) {
    const used = new Set(track.takes.flatMap((k) => k.clips.map((c) => c.take).filter(Boolean)))
    return track.takes.filter((k) => !used.has(k.id))
  }

  function usedBy(track, takeId) {
    return track.takes.some((k) => k.id !== takeId && k.clips.some((c) => c.take === takeId))
  }

  // Delete the track's take, with the recordings that only it uses.
  function dropTake(track, takeId) {
    const take = track.takes.find((k) => k.id === takeId)
    const sources = new Set(take.clips.map((c) => c.take).filter(Boolean))
    track.takes = track.takes.filter((k) => k.id !== takeId)
    dropUnused(track, sources)
    track.activeTakeId = versions(track).at(-1)?.id ?? null
  }

  function deleteTake(track) {
    const takeId = track.activeTakeId
    edit((d) => {
      const t = d.tracks.find((x) => x.id === track.id)
      if (t?.takes.some((k) => k.id === takeId)) dropTake(t, takeId)
    })
  }

  function deleteTrack(track) {
    edit((d) => (d.tracks = d.tracks.filter((t) => t.id !== track.id)))
    selectedTracks.delete(track.id)
    if (selectedTrack === track.id) selectedTrack = [...selectedTracks].at(-1) ?? null
  }

  function toStart() {
    queueMicrotask(wake)
    if (recording) return
    const wasPlaying = player.isPlaying
    player.stop()
    const start = loop?.active ? loop.start : 0
    player.seek(start)
    if (wasPlaying) player.play(state.data, start, playOptions())
  }

  function tick() {
    frame = null
    const pos = player.heardPosition()
    grid.sync(pos, player.isPlaying)
    clock.textContent = formatTime(pos)
    const { bar, beat } = barBeat(pos, state.data)
    where.textContent = `Bar ${bar}, beat ${beat}`
    if (player.isPlaying) {
      player.extend()
      timeline.follow(pos)
    }
    timeline.draw()
    if (player.isPlaying && !recording && !loop?.active && pos > projectLength(state.data) + 0.3) {
      player.stop()
      player.seek(projectLength(state.data))
      setIcon(playButton, 'play', 'Play (Space)')
    }
    // Keep drawing every frame only while something moves; otherwise wait for the next change.
    if (player.isPlaying || recording || timeline.busy) wake()
  }

  // Draw on the next frame. Called after every change, and by tick itself while playing or recording.
  function wake() {
    frame ??= requestAnimationFrame(tick)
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
      h(
        'label.tempo',
        { title: 'Tempo' },
        h('input', {
          type: 'number',
          min: 20,
          max: 300,
          value: p.tempo,
          'aria-label': 'Tempo',
          onchange: (e) => changeTiming(e, (d) => (d.tempo = Number(e.target.value))),
        }),
        h('span', 'BPM'),
      ),
      h(
        'select',
        {
          'aria-label': 'Time signature',
          title: 'Time signature',
          onchange: (e) => changeTiming(e, (d) => (d.timeSignature = e.target.value.split('/').map(Number))),
        },
        SIGNATURES.map((s) => h('option', { value: s, selected: s === p.timeSignature.join('/') }, s)),
      ),
      h(
        'div.click-controls',
        toggle('click', p.click.enabled ? 'Click on' : 'Click off', p.click.enabled, () =>
          edit((d) => (d.click.enabled = !d.click.enabled)),
        ),
        knob(h('div', { onchange: (e) => edit((d) => (d.click.volume = e.target.value)) }), {
          value: p.click.volume,
          max: 1,
          step: 0.05,
          reset: 0.7,
          label: 'Click volume',
        }),
        toggle(
          'countIn',
          p.click.countIn ? 'Count-in on: one bar of clicks before recording' : 'Count-in off',
          p.click.countIn,
          () => edit((d) => (d.click.countIn = !d.click.countIn)),
        ),
      ),
      h(
        'details.more',
        { open: settingsOpen, ontoggle: (e) => (settingsOpen = e.target.open) },
        h('summary', { 'aria-label': 'Settings', title: 'Settings' }, icon('settings')),
        h(
          'div.more-panel',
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
        ),
      ),
      exportMenu,
    )
    if (document.activeElement !== title) title.value = p.name
  }

  function toggle(name, label, on, onclick) {
    const button = h(`button.icon-button.toggle-icon${on ? '.on' : ''}`, { 'aria-pressed': String(on), onclick })
    setIcon(button, name, label)
    return button
  }

  function renderTracks() {
    const p = state.data
    const update = (track, mutate) => edit((d) => mutate(d.tracks.find((t) => t.id === track.id)))
    // Mute, solo and volume on a selected track change every selected track.
    const updateAll = (track, mutate) =>
      edit((d) => {
        for (const id of targets(track)) {
          const t = d.tracks.find((x) => x.id === id)
          if (t) mutate(t)
        }
      })
    tracksEl.replaceChildren(
      h('div.ruler-space'),
      ...p.tracks.map((track) => {
        const status = trackStatus(track)
        return h(
          `div.track${selectedTracks.has(track.id) ? '.selected' : ''}`,
          {
            dataset: { track: track.id, state: status.state },
            title: status.text,
            onclick: (e) => {
              // Using a control keeps the selection, so it can apply to all of it.
              if (e.target.closest('button, input, select, [role=slider]')) return select(track.id)
              select(track.id, e.shiftKey ? 'toggle' : 'only')
            },
          },
          h('input.track-name', {
            value: track.name,
            'aria-label': 'Track name',
            onchange: (e) => update(track, (t) => (t.name = e.target.value)),
          }),
          h(
            'div.ms',
            h(
              `button.toggle${track.muted ? '.on' : ''}`,
              {
                title: 'Mute',
                'aria-pressed': String(track.muted),
                onclick: () => {
                  const muted = !track.muted
                  updateAll(track, (t) => (t.muted = muted))
                },
              },
              'M',
            ),
            h(
              `button.toggle.solo${track.solo ? '.on' : ''}`,
              {
                title: 'Solo',
                'aria-pressed': String(track.solo),
                onclick: () => {
                  const solo = !track.solo
                  updateAll(track, (t) => (t.solo = solo))
                },
              },
              'S',
            ),
          ),
          knob(
            h('div', {
              oninput: (e) => {
                for (const id of targets(track)) volumeOverrides[id] = e.target.value
                player.updateMix(state.data, volumeOverrides)
              },
              onchange: (e) => {
                const volume = e.target.value
                updateAll(track, (t) => (t.volume = volume))
              },
            }),
            { value: track.volume, max: 1.5, step: 0.02, color: COLORS[track.gridSlot % COLORS.length] },
          ),
          versions(track).length > 1 &&
            h(
              'select',
              { 'aria-label': 'Take', onchange: (e) => update(track, (t) => (t.activeTakeId = e.target.value)) },
              versions(track).map((k, i) =>
                h('option', { value: k.id, selected: k.id === track.activeTakeId }, `Take ${i + 1}`),
              ),
            ),
          h('button.small.danger.delete-track', { title: 'Delete track', onclick: () => deleteTrack(track) }, '×'),
        )
      }),
      sleeve,
    )
  }

  // The state of the whole take, whose pieces can come from several recordings: shown as the track's
  // tooltip (the timeline shows converting and problems on the pieces themselves).
  function trackStatus(track) {
    const take = activeTake(track)
    if (!take) return { state: 'empty', text: 'Empty' }
    const sources = [...new Set(take.clips.map((c) => sourceTake(track, take, c)))].filter(Boolean)
    const broken = sources.find((k) => k.info?.status === 'error')
    if (broken) return { state: 'error', text: `Problem: ${broken.info.error}` }
    if (sources.some((k) => k.info?.status !== 'ready')) return { state: 'converting', text: 'Converting…' }
    const length = pieces(track).reduce((sum, p) => sum + clipLength(p.clip, p.duration), 0)
    const estimated = sources.some((k) => k.info.videoSync === 'estimated')
    return { state: 'ready', text: `${formatTime(length)} recorded${estimated ? ', video sync estimated' : ''}` }
  }

  // Takes are placed in seconds, so they stay put when the tempo changes; say so before changing it.
  function changeTiming(e, mutate) {
    const hasTakes = state.data.tracks.some((t) => t.takes.length)
    if (hasTakes && !confirm(TIMING_WARNING)) {
      renderSettings()
      return
    }
    edit(mutate)
  }

  async function importFiles(files) {
    for (const file of files) {
      if (!IMPORT_TYPES.test(file.name)) {
        toast(`"${file.name}" isn't an MP3, WAV, M4A or FLAC file.`, 'error')
        continue
      }
      const track = { ...newTrack(state.data.tracks), name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) }
      if (track.gridSlot < 0) return toast('A project can have up to 8 tracks.', 'error')
      try {
        const before = state.snapshot()
        await state.change((d) => d.tracks.push(track), { record: false })
        const takeId = await state.run(async () => {
          const res = await api.importAudio(projectId, track.id, file)
          state.set(res.project)
          state.history.record(before)
          return res.takeId
        })
        select(track.id, 'only')
        watch(takeId)
      } catch (e) {
        toast(`Couldn't import "${file.name}": ${e.message}`, 'error')
      }
    }
  }

  async function addTrack() {
    const track = newTrack(state.data.tracks)
    if (track.gridSlot < 0) return toast('A project can have up to 8 tracks.', 'error')
    await edit((d) => d.tracks.push(track))
    select(track.id, 'only')
  }

  function render() {
    queueMicrotask(wake)
    for (const key of Object.keys(volumeOverrides)) delete volumeOverrides[key]
    renderSettings()
    renderTracks()
    if (!recording) grid.render(state.data)
    player.updateMix(state.data)
    player.load(state.data)
    timeline.loadPeaks(state.data)
    const hasAudio = state.data.tracks.some((t) => pieces(t).length)
    playButton.disabled = !hasAudio || Boolean(recording)
  }

  function onKey(e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      return step(e.shiftKey ? 'redo' : 'undo')
    }
    if (e.target.closest('input, select, textarea')) return
    if (e.key === 'r' && !recording && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      toggleRecording()
    } else if (e.key === ' ') {
      e.preventDefault()
      if (recording) stopRecording()
      else togglePlay()
    } else if (e.key === 't' && !e.metaKey && !e.ctrlKey && !recording) {
      e.preventDefault()
      splitAtPlayhead()
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && !recording) {
      e.preventDefault()
      deletePicked()
    } else if (e.key === 'l' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      toggleLoop()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      toStart()
    }
  }

  root.replaceChildren(
    h(
      'section.project',
      h('header.bar.project-bar', h('a.link', { href: '#/' }, '← Projects'), title, settingsEl),
      h(
        'div.stage',
        grid.el,
        h(
          'div.side',
          preview,
          h('div.meter', meter),
          h('div.transport', h('div.time', clock, where), h('div.buttons', playButton, recordButton)),
        ),
        deviceList,
      ),
      h(
        'div.timeline',
        {
          ondragover: (e) => e.preventDefault(),
          ondrop: (e) => {
            e.preventDefault()
            importFiles([...e.dataTransfer.files])
          },
        },
        tracksEl,
        timeline.el,
      ),
    ),
  )
  render()
  wake()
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
    document.removeEventListener('pointerdown', closeExport)
    watching.clear()
    cancelAnimationFrame(frame)
    player.stop()
    grid.pause()
    recorder?.metronome?.stop()
    stream?.getTracks().forEach((t) => t.stop())
    engine.close()
  }
}
