import { api } from './api.js'
import { h } from './dom.js'
import { browserFamily, CHROME_ONLY, RECORDING_BROWSER } from './calibration.js'
import { calibrateView } from './views/calibrate.js'
import { projectView } from './views/project.js'
import { projectsView } from './views/projects.js'

const root = document.getElementById('app')
let cleanup = null

async function route() {
  await cleanup?.()
  cleanup = null
  const [, page, id] = location.hash.split('/')
  try {
    if (page === 'project' && id) cleanup = await projectView(root, id)
    else if (page === 'calibrate') cleanup = await calibrateView(root)
    else cleanup = await projectsView(root)
  } catch (e) {
    root.replaceChildren(
      h('section', h('h1', 'Something went wrong'), h('p', e.message), h('a', { href: '#/' }, 'Back')),
    )
  }
}

const status = await api.status()
if (!status.ffmpeg) document.body.prepend(h('p.banner', status.message))
if (browserFamily(navigator.userAgent) !== RECORDING_BROWSER) document.body.prepend(h('p.banner', CHROME_ONLY))
window.addEventListener('hashchange', route)
route()
