import { api } from '../api.js'
import { h, toast } from '../dom.js'
import { showMenu } from '../menu.js'
import { formatTime } from '../music.js'
import { editable, historyKey } from '../project-state.js'

// "2 h ago", "yesterday", "3 Nov": when a project was last changed.
export function editedAgo(iso, now = Date.now()) {
  const then = new Date(iso)
  const minutes = Math.round((now - then.getTime()) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  const sameYear = then.getFullYear() === new Date(now).getFullYear()
  return then.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

function details(p) {
  if (!p.tracks) return 'empty'
  const tracks = `${p.tracks} track${p.tracks === 1 ? '' : 's'}`
  return `${tracks} · ${Math.round(p.tempo)} BPM ${p.timeSignature.join('/')}`
}

// The start page: every project as a card with a picture of its video grid, newest first.
export async function projectsView(root) {
  const [projects, settings] = await Promise.all([api.projects(), api.settings()])
  const refresh = () => projectsView(root)

  const create = async () => {
    const project = await api.createProject({ name: 'Untitled' })
    location.hash = `#/project/${project.id}`
  }
  const remove = async (p) => {
    if (!confirm(`Delete "${p.name}" and all its recordings? This can't be undone.`)) return
    await api.deleteProject(p.id)
    localStorage.removeItem(historyKey(p.id))
    toast(`Deleted "${p.name}"`)
    refresh()
  }
  const duplicate = async (p) => {
    const copy = await api.duplicateProject(p.id)
    toast(`Made "${copy.name}"`)
    refresh()
  }
  const save = async (p, name) => {
    await api.saveProject(p.id, { ...editable(await api.project(p.id)), name })
    refresh()
  }

  // The name turns into a field; Enter or leaving it saves, Esc keeps the old name.
  function rename(p, nameEl) {
    const input = h('input.card-name', { value: p.name, 'aria-label': 'Project name', maxLength: 100 })
    let done = false
    const finish = (keep) => {
      if (done) return
      done = true
      const name = input.value.trim()
      if (!keep || !name || name === p.name) return input.replaceWith(nameEl)
      save(p, name).catch((e) => {
        toast(e.message, 'error')
        input.replaceWith(nameEl)
      })
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true)
      if (e.key === 'Escape') finish(false)
    })
    input.addEventListener('blur', () => finish(true))
    nameEl.replaceWith(input)
    input.select()
  }

  function card(p) {
    const href = `#/project/${p.id}`
    const empty = h('div.no-video', 'No video yet')
    const picture = h('img', {
      src: `${api.thumbnailUrl(p.id)}?v=${encodeURIComponent(p.updated)}`,
      alt: '',
      loading: 'lazy',
      onerror: () => picture.replaceWith(empty),
    })
    const nameEl = h('a.card-name', { href }, p.name)
    const more = h(
      'button.more',
      {
        title: 'More',
        'aria-label': `More for ${p.name}`,
        onclick: (e) =>
          showMenu(e, [
            { label: 'Rename', action: () => rename(p, nameEl) },
            { label: 'Duplicate', action: () => duplicate(p).catch((err) => toast(err.message, 'error')) },
            { label: 'Delete', action: () => remove(p).catch((err) => toast(err.message, 'error')) },
          ]),
      },
      '⋯',
    )
    return h(
      'li.card',
      { dataset: { project: p.id } },
      h('a.thumb', { href, tabIndex: -1 }, picture, p.length > 0 ? h('span.length', formatTime(p.length)) : null),
      h('div.card-title', nameEl, more),
      h('p.meta', details(p)),
      h('p.meta', `edited ${editedAgo(p.updated)}`),
    )
  }

  const calibration = settings.calibration
  const status = calibration
    ? h('span.calibration.ok', `● Delay calibrated (${(calibration.seconds * 1000).toFixed(1)} ms)`)
    : h(
        'span.calibration.warn',
        '● Not calibrated: new takes will be a little late. ',
        h('a', { href: '#/calibrate' }, 'Calibrate'),
      )

  root.replaceChildren(
    h(
      'section.projects',
      h(
        'header.bar',
        h('h1', 'TakeStack'),
        status,
        h('span.spacer'),
        calibration ? h('a.link', { href: '#/calibrate' }, 'Calibrate again') : null,
        projects.length ? h('button.big.primary', { onclick: create }, 'New project') : null,
      ),
      projects.length
        ? h('ul.cards', projects.map(card))
        : h(
            'div.empty-start',
            h('h2', 'Make your first project'),
            h('p.meta', 'A project holds the tracks of one song: record each part, then export them as one video.'),
            h('button.big.primary', { onclick: create }, 'New project'),
          ),
    ),
  )
}
