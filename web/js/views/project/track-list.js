import { api } from '../../api.js'
import { h, renderWhenIdle, toast } from '../../dom.js'
import { icon, setIcon } from '../../icons.js'
import { knob } from '../../knob.js'
import { formatTime } from '../../music.js'
import { activeTake, clipLength, pieces, sourceTake } from '../../playback.js'
import { versions } from '../../takes.js'
import { COLORS } from '../../timeline-view.js'

const IMPORT_TYPES = /\.(mp3|wav|m4a|flac)$/i
export const ESTIMATED =
  "Video sync estimated: the camera's sound didn't match the microphone, so the picture may be a little off. Check it while playing, or record again."

// The state of a track's take, whose pieces can come from several recordings: shown as the track's
// tooltip (the timeline shows converting and problems on the pieces themselves).
function trackStatus(track) {
  const take = activeTake(track)
  if (!take) return { state: 'empty', text: 'Empty' }
  const sources = [...new Set(take.clips.map((c) => sourceTake(track, take, c)))].filter(Boolean)
  const broken = sources.find((k) => k.info?.status === 'error')
  if (broken) return { state: 'error', text: `Problem: ${broken.info.error}`, note: `Problem: ${broken.info.error}` }
  if (sources.some((k) => k.info?.status !== 'ready')) return { state: 'converting', text: 'Converting…' }
  const length = pieces(track).reduce((sum, p) => sum + clipLength(p.clip, p.duration), 0)
  const estimated = sources.some((k) => k.info.videoSync === 'estimated')
  return {
    state: 'ready',
    text: `${formatTime(length)} recorded${estimated ? ', video sync estimated' : ''}`,
    ...(estimated && { note: ESTIMATED }),
  }
}

// The track heads next to the timeline (name, mute, solo, volume, delete), with a strip under the last
// one for adding a track or importing audio as one.
export function trackList(ctx, { deleteTrack, deleteTake }) {
  const { state, edit, projectId } = ctx
  const el = h('div.heads')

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

  async function addTrack() {
    try {
      const track = await state.addTrack()
      if (!track) return toast('A project can have up to 8 tracks.', 'error')
      ctx.select(track.id, 'only')
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  async function importFiles(files) {
    for (const file of files) {
      if (!IMPORT_TYPES.test(file.name)) {
        toast(`"${file.name}" isn't an MP3, WAV, M4A or FLAC file.`, 'error')
        continue
      }
      let track = null
      try {
        // Adding the track and importing into it are one step for undo.
        const before = await state.run(async () => state.snapshot())
        track = await state.addTrack({ name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) }, { record: false })
        if (!track) return toast('A project can have up to 8 tracks.', 'error')
        const takeId = await state.run(async () => {
          const res = await api.importAudio(projectId, track.id, file)
          state.set(res.project)
          state.record(before)
          return res.takeId
        })
        ctx.select(track.id, 'only')
        ctx.watch(takeId)
      } catch (e) {
        toast(`Couldn't import "${file.name}": ${e.message}`, 'error')
        // Take the empty track away again, so undo goes back to before it.
        if (track) {
          await state
            .change((d) => (d.tracks = d.tracks.filter((t) => t.id !== track.id)), { record: false })
            .catch(() => {})
        }
      }
    }
  }

  const render = renderWhenIdle(el, () => {
    const update = (track, mutate) =>
      edit((d) => {
        const t = d.tracks.find((x) => x.id === track.id)
        if (t) mutate(t)
      })
    // Mute, solo and volume on a selected track change every selected track.
    const updateAll = (track, mutate) =>
      edit((d) => {
        for (const id of ctx.targets(track)) {
          const t = d.tracks.find((x) => x.id === id)
          if (t) mutate(t)
        }
      })
    el.replaceChildren(
      h('div.ruler-space'),
      ...state.data.tracks.map((track) => {
        const status = trackStatus(track)
        return h(
          `div.track${ctx.selectedTracks.has(track.id) ? '.selected' : ''}`,
          {
            dataset: { track: track.id, state: status.state },
            title: status.text,
            onclick: (e) => {
              // Using a control keeps the selection, so it can apply to all of it.
              if (e.target.closest('button, input, select, [role=slider]')) return ctx.select(track.id)
              ctx.select(track.id, e.shiftKey ? 'toggle' : 'only')
            },
          },
          h('span.track-dot', {
            style: `--c: ${COLORS[track.gridSlot % COLORS.length]}`,
            title: 'Drag up or down to move the track',
            onpointerdown: (e) => dragTrack(e, track),
          }),
          h(
            'div.track-main',
            h('input.track-name', {
              value: track.name,
              'aria-label': 'Track name',
              onchange: (e) => update(track, (t) => (t.name = e.target.value)),
            }),
            versionPicker(track, update),
          ),
          status.note
            ? h(
                `span.track-alert.${status.state === 'error' ? 'error' : 'warn'}`,
                { title: status.note, role: 'img', 'aria-label': status.note },
                icon('warning'),
              )
            : null,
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
              oninput: (e) => ctx.previewVolume(ctx.targets(track), e.target.value),
              onchange: (e) => {
                const volume = e.target.value
                updateAll(track, (t) => (t.volume = volume))
              },
            }),
            { value: track.volume, max: 1.5, step: 0.02, color: COLORS[track.gridSlot % COLORS.length] },
          ),
          h(
            'button.small.danger.delete-track',
            {
              title: 'Delete track',
              onclick: (e) => {
                e.stopPropagation()
                deleteTrack(track)
              },
            },
            '×',
          ),
        )
      }),
      sleeve,
    )
  })

  // Dragging a track's dot up or down moves the track; a line shows where it will go.
  function dragTrack(e, track) {
    if (e.button !== 0) return
    e.preventDefault()
    const dot = e.currentTarget
    const row = dot.closest('.track')
    const rows = [...el.querySelectorAll('.track')]
    const from = rows.indexOf(row)
    let to = from
    dot.setPointerCapture(e.pointerId)
    row.classList.add('dragging')
    const mark = () =>
      rows.forEach((r, i) => {
        r.classList.toggle('drop-before', to !== from && i === to && to < from)
        r.classList.toggle('drop-after', to !== from && i === to && to > from)
      })
    const move = (ev) => {
      const index = rows.findIndex((r) => ev.clientY < r.getBoundingClientRect().bottom)
      to = index < 0 ? rows.length - 1 : index
      mark()
    }
    const up = () => {
      dot.removeEventListener('pointermove', move)
      dot.removeEventListener('pointerup', up)
      dot.removeEventListener('pointercancel', up)
      row.classList.remove('dragging')
      const target = to
      to = from
      mark()
      if (target === from) return
      edit((d) => {
        const i = d.tracks.findIndex((t) => t.id === track.id)
        if (i < 0) return
        const [moved] = d.tracks.splice(i, 1)
        d.tracks.splice(target, 0, moved)
      })
    }
    dot.addEventListener('pointermove', move)
    dot.addEventListener('pointerup', up)
    dot.addEventListener('pointercancel', up)
  }

  // With several versions (from recording round a loop): which one plays, and deleting it.
  function versionPicker(track, update) {
    const list = versions(track)
    if (list.length < 2) return null
    const index = Math.max(
      0,
      list.findIndex((k) => k.id === track.activeTakeId),
    )
    const show = (i) => update(track, (t) => (t.activeTakeId = list[i].id))
    const remove = h('button.small.danger', { onclick: () => deleteTake(track) })
    setIcon(remove, 'bin', 'Delete this take')
    return h(
      'div.versions',
      h('button.small', { title: 'Previous take', disabled: index === 0, onclick: () => show(index - 1) }, '‹'),
      h('span.count', { 'aria-label': `Take ${index + 1} of ${list.length}` }, `Take ${index + 1}/${list.length}`),
      h(
        'button.small',
        { title: 'Next take', disabled: index === list.length - 1, onclick: () => show(index + 1) },
        '›',
      ),
      remove,
    )
  }

  return { el, render, importFiles }
}
