import { api } from './api.js'
import { h, toast } from './dom.js'
import { formatTime } from './music.js'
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
  constructor(projectId, project, loop = () => null) {
    this.projectId = projectId
    this.project = project
    this.loop = loop
    this.separate = h('input', { type: 'checkbox' })
    this.onlyLoop = h('input', { type: 'checkbox' })
    this.loopLabel = h('span', ' Loop only')
    this.loopOption = h('label', { title: 'Only the stretch the loop covers' }, this.onlyLoop, this.loopLabel)
    this.cancelButton = h('button.danger', { hidden: true, onclick: () => this.cancel() }, 'Cancel')
    this.videoButton = h('button', { onclick: () => this.start('video') }, 'Export video')
    this.audioButton = h('button', { onclick: () => this.start('audio') }, 'Export audio')
    this.bar = h('div.progress-fill')
    this.status = h('p.export-status')
    this.files = h('ul.exports')
    this.el = h(
      'section.export',
      h('h2', 'Export'),
      h(
        'div.export-options',
        h(
          'label',
          {
            title:
              'One file per track, each with only its own sound and as long as the project, instead of everything together',
          },
          this.separate,
          ' Separate tracks',
        ),
        this.loopOption,
      ),
      h('div.buttons', this.videoButton, this.audioButton, this.cancelButton),
      h('div.progress', this.bar),
      this.status,
      this.files,
    )
    this.listFiles()
  }

  async listFiles() {
    let files
    try {
      files = await api.exports(this.projectId)
    } catch (e) {
      return this.files.replaceChildren(h('li', `Couldn't list earlier exports: ${e.message}`))
    }
    this.files.replaceChildren(
      ...files.slice(0, 10).map((f) => h('li', h('a', { href: f.url, download: f.file }, f.file))),
    )
  }

  // "Loop only" is there while there's a loop, saying which stretch it covers.
  refresh() {
    const loop = this.loop()
    this.loopOption.hidden = !loop
    if (!loop) this.onlyLoop.checked = false
    else this.loopLabel.textContent = ` Loop only (${formatTime(loop.start)}–${formatTime(loop.end)})`
  }

  busy(on) {
    this.videoButton.disabled = on
    this.audioButton.disabled = on
    this.cancelButton.hidden = !on
    this.el.classList.toggle('working', on)
  }

  dispose() {
    this.closed = true
  }

  async cancel() {
    if (!this.job) return
    this.cancelButton.disabled = true
    try {
      await api.cancelExport(this.projectId, this.job.id)
    } catch (e) {
      toast(`Couldn't cancel: ${e.message}`, 'error')
    } finally {
      this.cancelButton.disabled = false
    }
  }

  async start(kind) {
    const project = this.project()
    const body = { kind, separate: this.separate.checked }
    const loop = this.loop()
    if (this.onlyLoop.checked && !loop) {
      this.refresh()
      this.status.textContent = 'The loop has gone: make one again, or untick "Loop only".'
      return
    }
    if (loop && this.onlyLoop.checked) body.range = { start: loop.start, end: loop.end }
    // Videos always show each track's name.
    if (kind === 'video') {
      body.labels = Object.fromEntries(gridTracks(project.tracks).map((t) => [t.id, labelImage(t.name)]))
    }
    this.busy(true)
    this.bar.style.width = '0%'
    this.status.textContent = 'Starting…'
    try {
      let job = await api.export(this.projectId, body)
      this.job = job
      while (job.state === 'queued' || job.state === 'working') {
        this.bar.style.width = `${Math.round(job.progress * 100)}%`
        this.status.textContent = job.state === 'queued' ? 'Waiting…' : `Exporting… ${Math.round(job.progress * 100)}%`
        await new Promise((resolve) => setTimeout(resolve, 500))
        // The page was left: the export goes on, but there's nothing here to show it in.
        if (this.closed) return
        job = await api.exportJob(this.projectId, job.id)
      }
      if (job.state === 'cancelled') {
        this.bar.style.width = '0%'
        this.status.textContent = 'Export cancelled.'
        return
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
      this.job = null
      this.busy(false)
    }
  }
}
