import { h, renderWhenIdle } from '../../dom.js'
import { ExportPanel } from '../../export-panel.js'
import { icon, setIcon } from '../../icons.js'
import { knob } from '../../knob.js'
import { toggleShortcuts } from '../../shortcuts.js'

const SIGNATURES = ['2/4', '3/4', '4/4', '5/4', '6/8', '7/8', '12/8']
const TIMING_WARNING =
  "Recorded takes won't move or stretch to the new tempo: they stay at the same time, so they may no longer line up with the bars and the click. Change it anyway?"

function toggle(name, label, on, onclick) {
  const button = h(`button.icon-button.toggle-icon${on ? '.on' : ''}`, { 'aria-pressed': String(on), onclick })
  setIcon(button, name, label)
  return button
}

// The line at the top: the project name (edited in place), tempo, time signature, click, count-in,
// hearing yourself, settings and export.
export function titleBar(ctx) {
  const { state, edit, projectId } = ctx
  let settingsOpen = false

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

  const exportPanel = new ExportPanel(
    projectId,
    () => state.data,
    () => ctx.loop,
  )
  exportPanel.el.hidden = true
  const exportButton = h('button.icon-button', {
    'aria-expanded': 'false',
    onclick: () => showExport(exportPanel.el.hidden),
  })
  setIcon(exportButton, 'export', 'Export')
  // Kept across re-renders of the settings, so an export in progress keeps showing.
  const exportMenu = h('div.export-menu', exportButton, exportPanel.el)
  function showExport(open) {
    if (open) exportPanel.refresh()
    exportPanel.el.hidden = !open
    exportButton.setAttribute('aria-expanded', String(open))
    exportButton.classList.toggle('on', open)
  }
  const closeExport = (e) => {
    if (!exportPanel.el.hidden && !exportMenu.contains(e.target)) showExport(false)
  }
  document.addEventListener('pointerdown', closeExport)

  const settingsEl = h('div.settings')
  const helpButton = h(
    'button.icon-button.help',
    { title: 'Shortcuts (?)', 'aria-label': 'Shortcuts', onclick: () => toggleShortcuts() },
    '?',
  )

  // Takes are placed in seconds, so they stay put when the tempo changes; say so before changing it.
  function changeTiming(mutate) {
    const hasTakes = state.data.tracks.some((t) => t.takes.length)
    if (hasTakes && !confirm(TIMING_WARNING)) return render()
    edit(mutate)
  }

  const render = renderWhenIdle(settingsEl, () => {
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
          onchange: (e) => changeTiming((d) => (d.tempo = Number(e.target.value))),
        }),
        h('span', 'BPM'),
      ),
      h(
        'select',
        {
          'aria-label': 'Time signature',
          title: 'Time signature',
          onchange: (e) => changeTiming((d) => (d.timeSignature = e.target.value.split('/').map(Number))),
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
          p.click.countIn ? 'Count-in on: one bar of clicks before recording or playing' : 'Count-in off',
          p.click.countIn,
          () => edit((d) => (d.click.countIn = !d.click.countIn)),
        ),
      ),
      h(
        'div.click-controls',
        toggle(
          'monitor',
          !p.monitor.enabled
            ? 'Monitor off'
            : ctx.monitorSilent === 'speakers'
              ? 'Monitor on, but silent: the sound goes to the speakers, which would feed back'
              : ctx.monitorSilent === 'devices'
                ? 'Monitor on: heard once the microphone is open'
                : 'Monitor on: the microphone plays in the headphones',
          p.monitor.enabled,
          () => edit((d) => (d.monitor.enabled = !d.monitor.enabled)),
        ),
        knob(h('div', { onchange: (e) => edit((d) => (d.monitor.volume = e.target.value)) }), {
          value: p.monitor.volume,
          max: 1,
          step: 0.05,
          reset: 0.8,
          label: 'Monitor volume',
        }),
      ),
      h(
        'details.more',
        { open: settingsOpen, ontoggle: (e) => (settingsOpen = e.target.open) },
        h('summary', { 'aria-label': 'Settings', title: 'Settings' }, icon('settings')),
        h(
          'div.more-panel',
          // The sound devices, chosen for this laptop rather than the project.
          ctx.devicePicker ?? null,
          field(
            'Pre-roll before recording',
            h(
              'select',
              { onchange: (e) => edit((d) => (d.preRollBars = Number(e.target.value))) },
              [0, 1, 2].map((n) =>
                h(
                  'option',
                  { value: n, selected: n === (p.preRollBars ?? 1) },
                  n ? `${n} bar${n > 1 ? 's' : ''}` : 'Off',
                ),
              ),
            ),
          ),
          field(
            'Ask before deleting a track',
            h('input', {
              type: 'checkbox',
              checked: p.askBeforeDelete,
              onchange: (e) => edit((d) => (d.askBeforeDelete = e.target.checked)),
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
        ),
      ),
      exportMenu,
      helpButton,
    )
    if (document.activeElement !== title) title.value = p.name
  })

  return {
    el: h('header.bar.project-bar', h('a.link', { href: '#/' }, '← Projects'), title, settingsEl),
    render,
    // The loop changed: "Loop only" follows it.
    refreshExport: () => exportPanel.refresh(),
    dispose: () => {
      document.removeEventListener('pointerdown', closeExport)
      exportPanel.dispose()
    },
  }
}
