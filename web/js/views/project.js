import { api } from '../api.js'
import { h, toast } from '../dom.js'
import { browserFamily, ONLY_IN_CHROME, RECORDING_BROWSER } from '../calibration.js'
import { Engine } from '../engine.js'
import { setIcon } from '../icons.js'
import { barLength, formatTime, position as barBeat } from '../music.js'
import { heardKey, pieces, projectLength } from '../playback.js'
import { Player } from '../player.js'
import { ProjectState } from '../project-state.js'
import { TimelineView } from '../timeline-view.js'
import { VideoGrid } from '../video-grid.js'
import { editing } from './project/editing.js'
import { recordingPanel } from './project/recording.js'
import { toggleShortcuts } from '../shortcuts.js'
import { titleBar } from './project/title-bar.js'
import { ESTIMATED, trackList } from './project/track-list.js'

// The project page. The parts (title bar, track list, editing, recording) share one context, `ctx`:
// the project, the player and timeline, and what's selected, looped and being recorded.
export async function projectView(root, projectId) {
  const settings = await api.settings()
  const state = new ProjectState(await api.openProject(projectId), () => render())
  const engine = new Engine()
  const player = new Player(engine, (takeId) => api.takeUrl(projectId, takeId, 'audio'))
  const grid = new VideoGrid((takeId) => api.takeUrl(projectId, takeId, 'video'), {
    // Dragging a tile onto another swaps their places in the grid, and in the export.
    onSwap: (a, b) =>
      ctx.edit((d) => {
        const ta = d.tracks.find((t) => t.id === a)
        const tb = d.tracks.find((t) => t.id === b)
        if (ta && tb) [ta.gridSlot, tb.gridSlot] = [tb.gridSlot, ta.gridSlot]
      }),
  })
  const watching = new Set()
  const volumeOverrides = {}
  let frame = null

  const firstTrack = state.data.tracks[0]?.id ?? null
  const ctx = {
    projectId,
    settings,
    state,
    engine,
    player,
    grid,
    edit: (mutate) => state.change(mutate).catch((e) => toast(e.message, 'error')),
    // Recording goes to `selectedTrack`, the track clicked last; Shift+click selects more for editing together.
    selectedTrack: firstTrack,
    selectedTracks: new Set(firstTrack ? [firstTrack] : []),
    recording: null,
    loop: null,
    // Pieces copied with ⌘C, to paste with ⌘V.
    clipboard: null,
    // Why Monitor is on but can't be heard: 'devices' (not open yet), 'speakers', or null.
    monitorSilent: 'devices',
    select,
    deselect,
    targets,
    watch,
    wake,
    setLoop,
    toggleLoop,
    setRecording,
    previewVolume,
  }

  const clock = h('span.clock', '0:00')
  const where = h('span.where')
  const playButton = h('button.icon-button', { onclick: () => togglePlay() })
  setIcon(playButton, 'play', 'Play (Space)')

  const edits = editing(ctx)
  const timeline = new TimelineView({
    project: () => state.data,
    position: () => player.heardPosition(),
    recording: () => ctx.recording && { trackId: ctx.recording.trackId, from: ctx.recording.from },
    selected: () => ctx.selectedTracks,
    loop: () => ctx.loop,
    onLoop: (next) => setLoop({ ...next, active: true }),
    onLoopToggle: () => toggleLoop(),
    onLoopRemove: () => setLoop(null),
    onMenu: (target) => edits.openMenu(target),
    peaksUrl: (takeId) => api.takeUrl(projectId, takeId, 'peaks'),
    onSeek: (t) => seek(t),
    onRedraw: () => wake(),
    onSelect: (trackId, mode) => select(trackId, mode),
    onClips: (changes) => edits.moveClips(changes),
  })
  timeline.canvas.dataset.loop = 'none'
  ctx.timeline = timeline
  const bar = titleBar(ctx)
  ctx.renderBar = () => bar.render()
  const tracks = trackList(ctx, edits)
  const recorder = recordingPanel(ctx)

  // --- selection

  // 'only' selects just this track, 'add' adds it, 'toggle' adds or removes it; with no mode, a track
  // that's already selected keeps the selection as it is.
  function select(trackId, mode) {
    wake()
    const before = [ctx.selectedTrack, ...ctx.selectedTracks].join()
    const selected = ctx.selectedTracks
    if (mode === 'toggle' && selected.has(trackId)) {
      selected.delete(trackId)
      if (ctx.selectedTrack === trackId) ctx.selectedTrack = [...selected].at(-1) ?? null
    } else {
      if (mode === 'only' || (!mode && !selected.has(trackId))) ctx.selectedTracks = new Set()
      ctx.selectedTracks.add(trackId)
      ctx.selectedTrack = trackId
    }
    // Redrawing the track heads would take the focus from the control that was clicked.
    if ([ctx.selectedTrack, ...ctx.selectedTracks].join() !== before) tracks.render()
  }

  function selectAll() {
    if (!state.data.tracks.length) return
    ctx.selectedTracks = new Set(state.data.tracks.map((t) => t.id))
    ctx.selectedTrack ??= state.data.tracks[0].id
    timeline.pickAll()
    tracks.render()
    wake()
  }

  function deselect(trackId) {
    ctx.selectedTracks.delete(trackId)
    if (ctx.selectedTrack === trackId) ctx.selectedTrack = [...ctx.selectedTracks].at(-1) ?? null
  }

  // The tracks an edit on `track` applies to: all selected ones if it's one of them.
  function targets(track) {
    return ctx.selectedTracks.has(track.id) ? [...ctx.selectedTracks] : [track.id]
  }

  // Volume while a knob is being turned, before it's saved.
  function previewVolume(trackIds, volume) {
    for (const id of trackIds) volumeOverrides[id] = volume
    player.updateMix(state.data, volumeOverrides)
  }

  // --- transport

  function playOptions() {
    return { loop: ctx.loop?.active ? ctx.loop : null, click: true }
  }

  async function togglePlay() {
    if (ctx.recording) return
    if (player.isPlaying) {
      player.stop()
      grid.pause()
    } else {
      await engine.ensure()
      const { loop } = ctx
      if (loop?.active && (player.position < loop.start || player.position >= loop.end)) player.seek(loop.start)
      else if (player.position >= projectLength(state.data)) player.seek(0)
      // The count-in comes before playback too, but not when it restarts after a change.
      const countIn = state.data.click.countIn ? barLength(state.data) : 0
      player.play(state.data, player.position, { ...playOptions(), countIn })
    }
    setIcon(playButton, player.isPlaying ? 'pause' : 'play', player.isPlaying ? 'Pause (Space)' : 'Play (Space)')
    wake()
  }

  function seek(t) {
    wake()
    if (ctx.recording) return
    const wasPlaying = player.isPlaying
    player.stop()
    player.seek(t)
    if (wasPlaying) player.play(state.data, t, playOptions())
  }

  function toStart() {
    wake()
    if (ctx.recording) return
    const wasPlaying = player.isPlaying
    player.stop()
    const start = ctx.loop?.active ? ctx.loop.start : 0
    player.seek(start)
    if (wasPlaying) player.play(state.data, start, playOptions())
  }

  function setLoop(next) {
    wake()
    ctx.loop = next
    // The loop is drawn on the ruler; this is for tests and assistive tech.
    timeline.canvas.dataset.loop = next ? (next.active ? 'on' : 'off') : 'none'
    if (player.isPlaying && !ctx.recording) {
      const pos = player.currentPosition()
      const outside = next?.active && (pos < next.start || pos >= next.end)
      if (outside) player.play(state.data, next.start, playOptions())
      else player.restart(state.data, playOptions())
    }
  }

  function toggleLoop() {
    if (ctx.loop) setLoop({ ...ctx.loop, active: !ctx.loop.active })
  }

  // Recording started (with where it plays from) or stopped (null).
  function setRecording(recording) {
    wake()
    const previous = ctx.recording
    ctx.recording = recording
    if (recording) {
      grid.render(state.data, recording.trackId)
      playButton.disabled = true
      return
    }
    player.stop()
    player.seek(previous?.from ?? player.position)
    playButton.disabled = false
    grid.render(state.data)
  }

  async function step(direction) {
    if (ctx.recording) return
    try {
      const done = await state.step(direction)
      if (!done) toast(direction === 'undo' ? 'Nothing to undo' : 'Nothing to redo')
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  // --- drawing

  function tick() {
    frame = null
    const pos = player.heardPosition()
    grid.sync(pos, player.isPlaying)
    clock.textContent = formatTime(pos)
    const { bar: barNumber, beat } = barBeat(pos, state.data)
    where.textContent = `Bar ${barNumber}, beat ${beat}`
    if (player.isPlaying) {
      player.extend()
      timeline.follow(pos)
    }
    timeline.draw()
    recorder.showProgress()
    if (player.isPlaying && !ctx.recording && !ctx.loop?.active && pos > projectLength(state.data) + 0.3) {
      player.stop()
      player.seek(projectLength(state.data))
      setIcon(playButton, 'play', 'Play (Space)')
    }
    // Keep drawing every frame only while something moves; otherwise wait for the next change.
    if (player.isPlaying || ctx.recording || timeline.busy) wake()
  }

  // Draw on the next frame. Called after every change, and by tick itself while playing or recording.
  function wake() {
    frame ??= requestAnimationFrame(tick)
  }

  // What's playing was scheduled from the project as it was when playback started.
  let heard = null

  function render() {
    wake()
    // Tracks gone by deleting or undoing aren't selected any more.
    const ids = new Set(state.data.tracks.map((t) => t.id))
    for (const id of [...ctx.selectedTracks]) if (!ids.has(id)) deselect(id)
    if (ctx.selectedTrack && !ids.has(ctx.selectedTrack)) ctx.selectedTrack = null
    // Turning the click on or off, or its volume, is heard at once too.
    const key = heardKey(state.data) + JSON.stringify([state.data.click.enabled, state.data.click.volume])
    if (player.isPlaying && !ctx.recording && key !== heard) {
      player.restart(state.data, playOptions())
    }
    heard = key
    for (const key of Object.keys(volumeOverrides)) delete volumeOverrides[key]
    bar.render()
    tracks.render()
    if (!ctx.recording) grid.render(state.data)
    player.updateMix(state.data)
    recorder.updateMonitor()
    // A take that just became ready can only be heard once its audio is loaded.
    player.load(state.data).then((loaded) => {
      if (loaded && player.isPlaying && !ctx.recording) player.restart(state.data, playOptions())
    })
    timeline.loadPeaks(state.data)
    playButton.disabled = !state.data.tracks.some((t) => pieces(t).length) || Boolean(ctx.recording)
  }

  // Follow a take until it's converted.
  function watch(takeId) {
    if (watching.has(takeId)) return
    watching.add(takeId)
    const poll = async () => {
      if (!watching.has(takeId)) return
      try {
        const info = await api.take(projectId, takeId)
        state.setTakeInfo(takeId, info)
        if (info.status === 'ready' || info.status === 'error') {
          // Say so when a take turns out to have a problem, rather than only on its track.
          const track = state.data.tracks.find((t) => t.takes.some((k) => k.id === takeId))
          const name = track ? `"${track.name}": ` : ''
          if (info.status === 'error') toast(`${name}the take could not be used: ${info.error}`, 'error')
          else if (info.videoSync === 'estimated') toast(`${name}${ESTIMATED}`, 'error')
          return watching.delete(takeId)
        }
      } catch {
        return watching.delete(takeId)
      }
      setTimeout(poll, 1000)
    }
    poll()
  }

  function onKey(e) {
    // With the shortcuts list open, keys only close it.
    if (e.target.closest('dialog')) {
      if (e.key === '?') toggleShortcuts()
      return
    }
    // Typing in a field keeps its own undo.
    if (e.target.closest('input, textarea')) return
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      return step(e.shiftKey ? 'redo' : 'undo')
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      return selectAll()
    }
    const command = { c: edits.copyPicked, v: edits.paste, d: edits.duplicatePicked }[e.key.toLowerCase()]
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && command && !ctx.recording) {
      e.preventDefault()
      return command()
    }
    if (e.target.closest('select')) return
    // Enter presses a focused button or menu item rather than going to the start.
    if (e.key === 'Enter' && e.target.closest('button, a, summary, [role=button], [role=menuitem]')) return
    if (e.key === ' ' && e.target.closest('[role=menuitem]')) return
    const plain = !e.metaKey && !e.ctrlKey
    if (e.key === 'r' && !ctx.recording && plain) {
      e.preventDefault()
      recorder.toggle()
    } else if (e.key === ' ') {
      e.preventDefault()
      if (ctx.recording) recorder.stop()
      else togglePlay()
    } else if (e.key === 't' && plain && !ctx.recording) {
      e.preventDefault()
      edits.splitAtPlayhead()
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && !ctx.recording) {
      e.preventDefault()
      edits.deletePicked()
    } else if (e.key === 'l' && plain) {
      e.preventDefault()
      toggleLoop()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      toStart()
    } else if (e.key === 'z' && plain) {
      e.preventDefault()
      timeline.fit(projectLength(state.data))
      wake()
    } else if (e.key === '?') {
      e.preventDefault()
      toggleShortcuts()
    }
  }

  root.replaceChildren(
    h(
      'section.project',
      bar.el,
      h(
        'div.stage',
        grid.el,
        h(
          'div.side',
          recorder.camera,
          h('div.meter', recorder.meter),
          h('div.transport', h('div.time', clock, where), h('div.buttons', playButton, recorder.recordButton)),
        ),
      ),
      h(
        'div.timeline',
        {
          ondragover: (e) => e.preventDefault(),
          ondrop: (e) => {
            e.preventDefault()
            tracks.importFiles([...e.dataTransfer.files])
          },
        },
        tracks.el,
        timeline.el,
      ),
    ),
  )
  render()
  document.addEventListener('keydown', onKey)
  // A project with nothing recorded isn't kept (the server checks). Closing the tab only marks it, so a
  // reload, which opens it again, keeps it.
  const isEmpty = () => !state.data.tracks.some((t) => t.takes.length)
  const onHide = () => isEmpty() && navigator.sendBeacon(api.discardUrl(projectId, { later: true }))
  window.addEventListener('pagehide', onHide)
  for (const track of state.data.tracks)
    for (const take of track.takes) if (take.info?.status === 'processing') watch(take.id)
  if (browserFamily(navigator.userAgent) === RECORDING_BROWSER) recorder.openDevices()
  else recorder.unavailable(ONLY_IN_CHROME)

  return async () => {
    document.removeEventListener('keydown', onKey)
    window.removeEventListener('pagehide', onHide)
    bar.dispose()
    watching.clear()
    cancelAnimationFrame(frame)
    player.stop()
    grid.pause()
    recorder.dispose()
    engine.close()
    await state.run(async () => {})
    if (isEmpty() && (await api.discardProject(projectId).catch(() => null))?.discarded)
      localStorage.removeItem(state.historyKey)
  }
}
