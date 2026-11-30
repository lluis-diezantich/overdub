import { api } from './api.js'
import { h, toast } from './dom.js'
import { gridTracks } from './playback.js'

const LABEL_FONT = '600 30px system-ui, -apple-system, sans-serif'

// Track names drawn here, in the page's font, and overlaid by the server on the export.
export function labelImage(text) {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  ctx.font = LABEL_FONT
  const width = Math.ceil(ctx.measureText(text).width) + 24
  canvas.width = width
  canvas.height = 46
  ctx.font = LABEL_FONT
  ctx.fillStyle = 'rgb(0 0 0 / 0.55)'
  ctx.beginPath()
  ctx.roundRect(0, 0, width, 46, 8)
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, 12, 24)
  return canvas.toDataURL('image/png')
}

export class ExportPanel {
  constructor(projectId, project) {
    this.projectId = projectId
    this.project = project
    this.border = h('input', { type: 'checkbox' })
    this.labels = h('input', { type: 'checkbox', checked: true })
    this.videoButton = h('button', { onclick: () => this.start('video') }, 'Export video (MP4)')
    this.audioButton = h('button', { onclick: () => this.start('audio') }, 'Export audio (WAV)')
    this.tracksButton = h(
      'button',
      {
        onclick: () => this.start('tracks'),
        title: 'One full-frame video per track, each with only its own sound, all as long as the project',
      },
      'Export each track (MP4s)',
    )
    this.bar = h('div.progress-fill')
    this.status = h('p.export-status')
    this.files = h('ul.exports')
    this.el = h(
      'section.export',
      h('h2', 'Export'),
      h('div.export-options', h('label', this.labels, ' Track names'), h('label', this.border, ' Border')),
      h('div.buttons', this.videoButton, this.tracksButton, this.audioButton),
      h('div.progress', this.bar),
      this.status,
      this.files,
    )
    this.listFiles()
  }

  async listFiles() {
    const files = await api.exports(this.projectId)
    this.files.replaceChildren(
      ...files.slice(0, 10).map((f) => h('li', h('a', { href: f.url, download: f.file }, f.file))),
    )
  }

  busy(on) {
    this.videoButton.disabled = on
    this.tracksButton.disabled = on
    this.audioButton.disabled = on
    this.el.classList.toggle('working', on)
  }

  async start(kind) {
    const project = this.project()
    const body = { kind, border: this.border.checked }
    if (kind !== 'audio' && this.labels.checked) {
      body.labels = Object.fromEntries(gridTracks(project.tracks).map((t) => [t.id, labelImage(t.name)]))
    }
    this.busy(true)
    this.bar.style.width = '0%'
    this.status.textContent = 'Starting…'
    try {
      let job = await api.export(this.projectId, body)
      while (job.state === 'queued' || job.state === 'working') {
        this.bar.style.width = `${Math.round(job.progress * 100)}%`
        this.status.textContent = job.state === 'queued' ? 'Waiting…' : `Exporting… ${Math.round(job.progress * 100)}%`
        await new Promise((resolve) => setTimeout(resolve, 500))
        job = await api.exportJob(this.projectId, job.id)
      }
      if (job.state === 'error') throw new Error(job.error)
      this.bar.style.width = '100%'
      const files = job.result.files ?? [job.result]
      this.status.replaceChildren(
        'Done: ',
        ...files.flatMap((f, i) => [i ? ', ' : '', h('a', { href: f.url, download: f.file }, f.file)]),
        job.result.clipped ? ' The mix is louder than full scale and may distort: turn some tracks down.' : '',
      )
      this.listFiles()
    } catch (e) {
      this.status.textContent = `Export failed: ${e.message}`
      toast(`Export failed: ${e.message}`, 'error')
    } finally {
      this.busy(false)
    }
  }
}
