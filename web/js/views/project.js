import { api } from '../api.js'
import { h, toast } from '../dom.js'
import { checkInput, checkOutput, openStream, outputLabel } from '../devices.js'
import { Engine } from '../engine.js'
import { formatTime, position as barBeat } from '../music.js'
import { activeTake, pieces, projectLength, sourceTake } from '../playback.js'
import { Player } from '../player.js'
import { VideoGrid } from '../video-grid.js'
import { TimelineView } from '../timeline-view.js'
import { ExportPanel } from '../export-panel.js'
import { showMenu } from '../menu.js'
import { clipIndexAt, cutOut, joinNext, nextInTake, removeClip, restoreWhole, sortClips, splitClip } from '../edits.js'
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
  let selectedTrack = state.data.tracks[0]?.id ?? null
  let frame = null
  const player = new Player(engine, (takeId) => api.takeUrl(projectId, takeId, 'audio'))
  const grid = new VideoGrid((takeId) => api.takeUrl(projectId, takeId, 'video'))
  const volumeOverrides = {}
  let loop = null
  let punchIn = localStorage.getItem('takestack.punchIn') === '1'

  const preview = h('video.preview', { muted: true, autoplay: true, playsInline: true })
  const meter = h('div.meter-fill')
  const deviceList = h('ul.devices')
  const recordButton = h('button.record', { onclick: () => toggleRecording(), disabled: true }, 'Record')
  const clock = h('span.clock', '0:00')
  const where = h('span.where')
  const playButton = h('button', { onclick: () => togglePlay() }, 'Play')
  const startButton = h('button', { onclick: () => toStart(), title: 'Back to the start (Enter)' }, '⏮ Start')
  const tracksEl = h('div.heads')
  const exportPanel = new ExportPanel(projectId, () => state.data)
  exportPanel.el.hidden = true
  const exportButton = h(
    'button',
    {
      'aria-expanded': 'false',
      onclick: () => {
        exportPanel.el.hidden = !exportPanel.el.hidden
        exportButton.setAttribute('aria-expanded', String(!exportPanel.el.hidden))
        exportButton.classList.toggle('on', !exportPanel.el.hidden)
        if (!exportPanel.el.hidden) exportPanel.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      },
    },
    'Export…',
  )
  const punchButton = h(
    `button.punch${punchIn ? '.on' : ''}`,
    {
      onclick: () => togglePunchIn(),
      'aria-pressed': String(punchIn),
      title: 'Punch-in: recording on a track that has a take only replaces from where you start to where you stop',
    },
    'Punch-in',
  )
  const loopButton = h(
    'button',
    {
      onclick: () => toggleLoop(),
      disabled: true,
      'aria-pressed': 'false',
      title: 'Drag on the ruler to make a loop (L)',
    },
    'Loop',
  )
  const undoButton = h('button', { onclick: () => step('undo'), title: 'Undo (⌘Z)' }, 'Undo')
  const redoButton = h('button', { onclick: () => step('redo'), title: 'Redo (⇧⌘Z)' }, 'Redo')
  const timeline = new TimelineView({
    project: () => state.data,
    position: () => player.heardPosition(),
    recording: () => recording && { trackId: recording.trackId, from: recording.from },
    selected: () => selectedTrack,
    loop: () => loop,
    onLoop: (next) => setLoop({ ...next, active: true }),
    onLoopToggle: () => toggleLoop(),
    onLoopRemove: () => setLoop(null),
    onMenu: (target) => openMenu(target),
    peaksUrl: (takeId) => api.takeUrl(projectId, takeId, 'peaks'),
    onSeek: (t) => seek(t),
    onSelect: (trackId) => {
      selectedTrack = trackId
      renderTracks()
    },
    onClip: (trackId, takeId, index, clip) =>
      editClips(trackId, takeId, (clips) => clips.map((c, i) => (i === index ? clip : c))),
  })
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
      player.stop()
      const trackId = selectedTrack
      const from = player.position
      // With punch-in on, the new take keeps the current take before and after the recorded stretch.
      const base = punchIn ? activeTake(state.data.tracks.find((t) => t.id === trackId)) : null
      recorder = new TakeRecorder(engine, stream)
      const { playAt } = await recorder.start(state.data, {
        from,
        onPlay: (at, from) => player.play(state.data, from, { at, exclude: trackId }),
      })
      recording = { trackId, playAt, from, baseId: base?.id ?? null }
      grid.render(state.data, trackId)
      recordButton.textContent = 'Stop'
      recordButton.classList.add('on')
      playButton.disabled = true
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      recordButton.disabled = false
    }
  }

  // Make the new take keep the base take's pieces outside what was just recorded. `end` is the timeline
  // position of the last recorded sample before the delay correction. Not a separate undo step: undoing the
  // recording removes both.
  function punchInto(trackId, takeId, baseId, end) {
    const track = state.data.tracks.find((t) => t.id === trackId)
    const recorded = track.takes.find((k) => k.id === takeId)
    const base = track.takes.find((k) => k.id === baseId)
    const clip = recorded.clips[0]
    const to = end - (recorded.info.latency ?? 0)
    if (!base || to - clip.start < 0.05) return
    const durationOf = (c) => sourceTake(track, base, c)?.info?.duration ?? null
    const around = cutOut(
      base.clips.map((c) => ({ ...c, take: c.take ?? baseId })),
      durationOf,
      clip.start,
      to,
    )
    const length = Math.round((to - clip.start) * 1e6) / 1e6
    state
      .change(
        (d) => {
          const take = d.tracks.find((t) => t.id === trackId)?.takes.find((k) => k.id === takeId)
          if (take) take.clips = sortClips([...around, { ...clip, length }])
        },
        { record: false },
      )
      .catch((e) => toast(e.message, 'error'))
  }

  function togglePunchIn() {
    punchIn = !punchIn
    localStorage.setItem('takestack.punchIn', punchIn ? '1' : '0')
    punchButton.classList.toggle('on', punchIn)
    punchButton.setAttribute('aria-pressed', String(punchIn))
  }

  async function stopRecording() {
    const { trackId, baseId } = recording
    recording = null
    const startedFrom = player.playing?.from ?? player.position
    player.stop()
    player.seek(startedFrom)
    playButton.disabled = false
    grid.render(state.data)
    recordButton.textContent = 'Record'
    recordButton.classList.remove('on')
    recordButton.disabled = true
    try {
      const take = await recorder.stop()
      const takeId = await state.run(async () => {
        const before = state.snapshot()
        const res = await api.newTake(projectId, {
          trackId,
          recordStart: take.recordStart,
          recordFrom: take.recordFrom,
          mediaStart: take.mediaStart,
          hasVideo: take.hasVideo,
          browser: browserFamily(navigator.userAgent),
        })
        state.set(res.project)
        state.history.record(before)
        return res.takeId
      })
      if (baseId) punchInto(trackId, takeId, baseId, take.recordStart + take.duration)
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

  async function togglePlay() {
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
    playButton.textContent = player.isPlaying ? 'Pause' : 'Play'
  }

  function seek(t) {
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
      const take = d.tracks.find((t) => t.id === trackId)?.takes.find((k) => k.id === takeId)
      if (take) take.clips = sortClips(change(take.clips))
    })
  }

  // Edits queue up behind any save in progress, so work out which piece to change when the edit runs.
  function splitAtPlayhead() {
    const track = state.data.tracks.find((t) => t.id === selectedTrack)
    const take = track?.takes.find((k) => k.id === track.activeTakeId)
    const duration = take && ((c) => sourceTake(track, take, c)?.info?.duration ?? null)
    const at = player.heardPosition()
    const index = take ? clipIndexAt(take.clips, duration, at) : -1
    if (index < 0 || duration(take.clips[index]) == null) {
      return toast('Put the playhead over a take on the selected track to split it.')
    }
    editClips(track.id, take.id, (clips) => splitClip(clips, clipIndexAt(clips, duration, at), at, duration) ?? clips)
  }

  function deletePicked() {
    if (timeline.pickedIndex() < 0) return toast('Click a piece of a take first, then press Delete.')
    const { trackId, takeId, clip } = timeline.picked
    const owner = state.data.tracks.find((t) => t.id === trackId)
    const ownerTake = owner.takes.find((k) => k.id === takeId)
    if (ownerTake.clips.length === 1 && usedBy(owner, takeId)) {
      return toast(`${usedBy(owner, takeId)} (a punch-in) uses this take; delete that one first.`, 'error')
    }
    const key = JSON.stringify(clip)
    timeline.picked = null
    edit((d) => {
      const track = d.tracks.find((t) => t.id === trackId)
      const take = track?.takes.find((k) => k.id === takeId)
      if (!take) return
      take.clips = take.clips.filter((c) => JSON.stringify(c) !== key)
      if (take.clips.length) return
      // The last piece goes: the take goes with it.
      track.takes = track.takes.filter((k) => k.id !== takeId)
      track.activeTakeId = track.takes.at(-1)?.id ?? null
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
    loop = next
    loopButton.disabled = !loop
    loopButton.classList.toggle('on', Boolean(loop?.active))
    loopButton.setAttribute('aria-pressed', String(Boolean(loop?.active)))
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

  // A take that another take borrows pieces from (around a punch-in) has to stay.
  function usedBy(track, takeId) {
    const i = track.takes.findIndex((k) => k.id !== takeId && k.clips.some((c) => c.take === takeId))
    return i < 0 ? null : `Take ${i + 1}`
  }

  function deleteTake(track) {
    const user = usedBy(track, track.activeTakeId)
    if (user) return toast(`${user} (a punch-in) uses this take; delete that one first.`, 'error')
    edit((d) => {
      const t = d.tracks.find((x) => x.id === track.id)
      t.takes = t.takes.filter((k) => k.id !== track.activeTakeId)
      t.activeTakeId = t.takes.at(-1)?.id ?? null
    })
  }

  function deleteTrack(track) {
    edit((d) => (d.tracks = d.tracks.filter((t) => t.id !== track.id)))
    if (selectedTrack === track.id) selectedTrack = null
  }

  function toStart() {
    if (recording) return
    const wasPlaying = player.isPlaying
    player.stop()
    const start = loop?.active ? loop.start : 0
    player.seek(start)
    if (wasPlaying) player.play(state.data, start, playOptions())
  }

  function tick() {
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
    undoButton.disabled = !state.history.canUndo || Boolean(recording)
    redoButton.disabled = !state.history.canRedo || Boolean(recording)
    if (player.isPlaying && !recording && !loop?.active && pos > projectLength(state.data) + 0.3) {
      player.stop()
      player.seek(projectLength(state.data))
      playButton.textContent = 'Play'
    }
    frame = requestAnimationFrame(tick)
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
          onchange: (e) => changeTiming(e, (d) => (d.tempo = Number(e.target.value))),
        }),
      ),
      field(
        'Time',
        h(
          'select',
          { onchange: (e) => changeTiming(e, (d) => (d.timeSignature = e.target.value.split('/').map(Number))) },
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
    const update = (track, mutate) => edit((d) => mutate(d.tracks.find((t) => t.id === track.id)))
    tracksEl.replaceChildren(
      h('div.ruler-space'),
      ...p.tracks.map((track) => {
        const active = track.takes.find((k) => k.id === track.activeTakeId)
        const info = active?.info
        return h(
          `div.track${track.id === selectedTrack ? '.selected' : ''}`,
          { onclick: () => ((selectedTrack = track.id), renderTracks()), dataset: { track: track.id } },
          h('input.track-name', {
            value: track.name,
            'aria-label': 'Track name',
            onchange: (e) => update(track, (t) => (t.name = e.target.value)),
          }),
          h(
            `button.toggle${track.muted ? '.on' : ''}`,
            {
              title: 'Mute',
              'aria-pressed': String(track.muted),
              onclick: () => update(track, (t) => (t.muted = !t.muted)),
            },
            'M',
          ),
          h(
            `button.toggle.solo${track.solo ? '.on' : ''}`,
            {
              title: 'Solo',
              'aria-pressed': String(track.solo),
              onclick: () => update(track, (t) => (t.solo = !t.solo)),
            },
            'S',
          ),
          h('input.volume', {
            type: 'range',
            min: 0,
            max: 1.5,
            step: 0.01,
            value: track.volume,
            'aria-label': 'Volume',
            oninput: (e) => {
              volumeOverrides[track.id] = Number(e.target.value)
              player.updateMix(state.data, volumeOverrides)
            },
            onchange: (e) => update(track, (t) => (t.volume = Number(e.target.value))),
          }),
          track.takes.length > 1 &&
            h(
              'select',
              { 'aria-label': 'Take', onchange: (e) => update(track, (t) => (t.activeTakeId = e.target.value)) },
              track.takes.map((k, i) =>
                h(
                  'option',
                  { value: k.id, selected: k.id === track.activeTakeId },
                  `Take ${i + 1}${k.clips.some((c) => c.take) ? ' (punch-in)' : ''}`,
                ),
              ),
            ),
          h('span.take-status', info ? statusText(info) : 'Empty'),
          active && h('button.small', { title: 'Delete this take', onclick: () => deleteTake(track) }, 'Delete take'),
          h('button.small.danger', { title: 'Delete track', onclick: () => deleteTrack(track) }, '×'),
        )
      }),
    )
  }

  function statusText(info) {
    if (info.status === 'ready')
      return `${formatTime(info.duration)}${info.videoSync === 'estimated' ? ' (video sync estimated)' : ''}`
    if (info.status === 'error') return `Problem: ${info.error}`
    return info.status === 'uploading' ? 'Uploading…' : 'Converting…'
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
        selectedTrack = track.id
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
    selectedTrack = track.id
    renderTracks()
  }

  function render() {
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
      h('header.bar', h('a.link', { href: '#/' }, '← Projects'), h('h1', state.data.name)),
      settingsEl,
      h(
        'div.stage',
        grid.el,
        h(
          'div.side',
          preview,
          h('div.meter', meter),
          h(
            'div.transport',
            h('div.time', clock, where),
            h('div.buttons', startButton, playButton, punchButton, recordButton),
          ),
        ),
        deviceList,
      ),
      h(
        'div.timeline-tools',
        h('button', { onclick: () => addTrack() }, '+ Add track'),
        exportButton,
        h(
          'label.button',
          'Import audio…',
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
        ),
        undoButton,
        redoButton,
        loopButton,
        h('button', { onclick: () => timeline.zoom(1 / 1.5), title: 'Zoom out' }, '−'),
        h('button', { onclick: () => timeline.zoom(1.5), title: 'Zoom in' }, '+'),
        h(
          'span.hint',
          'Drag a take to move it, its edges to trim. T splits at the playhead, Delete removes the clicked piece, right-click for more. Drag on the ruler to loop; click the loop to turn it on or off, double-click to remove it. Alt: no snapping.',
        ),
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
      exportPanel.el,
    ),
  )
  render()
  frame = requestAnimationFrame(tick)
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
    cancelAnimationFrame(frame)
    player.stop()
    grid.pause()
    recorder?.metronome?.stop()
    stream?.getTracks().forEach((t) => t.stop())
    engine.close()
  }
}
