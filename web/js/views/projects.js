import { api } from '../api.js'
import { formatDate, h, toast } from '../dom.js'
import { formatTime } from '../music.js'

export async function projectsView(root) {
  const projects = await api.projects()
  const create = async () => {
    const project = await api.createProject({ name: 'Untitled' })
    location.hash = `#/project/${project.id}`
  }
  const remove = async (p) => {
    if (!confirm(`Delete "${p.name}" and all its recordings? This can't be undone.`)) return
    await api.deleteProject(p.id)
    toast(`Deleted "${p.name}"`)
    projectsView(root)
  }
  const rename = async (p) => {
    const name = prompt('New name', p.name)
    if (!name?.trim()) return
    const project = await api.openProject(p.id)
    const { editable } = await import('../project-state.js')
    await api.saveProject(p.id, { ...editable(project), name })
    projectsView(root)
  }
  root.replaceChildren(
    h(
      'section.projects',
      h('header.bar', h('h1', 'Projects'), h('a.link', { href: '#/calibrate' }, 'Calibrate delay')),
      h('button.big.primary', { onclick: create }, 'New project'),
      projects.length
        ? h(
            'ul.project-list',
            projects.map((p) =>
              h(
                'li',
                h('a.name', { href: `#/project/${p.id}` }, p.name),
                h('span.meta', formatTime(p.length)),
                h('span.meta', formatDate(p.updated)),
                h('button', { onclick: () => rename(p) }, 'Rename'),
                h('button.danger', { onclick: () => remove(p) }, 'Delete'),
              ),
            ),
          )
        : h('p.empty', 'No projects yet.'),
    ),
  )
}
