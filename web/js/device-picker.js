import { h } from './dom.js'
import { chooseDevices, cleanLabel, deviceChoices, listDevices } from './devices.js'

// Menus for the input, its channel and the output. `onChange(what)` is told which changed ('input',
// 'channel' or 'output') once the choice is stored.
export function devicePicker(onChange) {
  const input = h('select', { 'aria-label': 'Input', onchange: () => pick('input', { input: input.value }) })
  const channel = h('select', {
    'aria-label': 'Input channel',
    onchange: () => {
      const { channels } = deviceChoices()
      pick('channel', { channels: { ...channels, [current?.input.id]: channel.value } })
    },
  })
  const output = h('select', { 'aria-label': 'Output', onchange: () => pick('output', { output: output.value }) })
  const channelField = h('label', h('span', 'Input channel'), channel)
  const el = h(
    'div.device-picker',
    h('label', h('span', 'Input'), input),
    channelField,
    h('label', h('span', 'Output'), output),
  )
  let current = null

  function pick(what, change) {
    chooseDevices(change)
    onChange(what)
  }

  const option = (d, chosen) => h('option', { value: d.deviceId, selected: d.deviceId === chosen }, cleanLabel(d.label))

  // Fill the menus from the devices there are now; `devices` is what's open (from openChosen).
  async function show(devices) {
    current = devices
    const { inputs, outputs } = await listDevices()
    const choices = deviceChoices()
    const systemInput = h('option', { value: '', selected: !choices.input }, 'As in macOS Sound settings')
    input.replaceChildren(
      systemInput,
      ...inputs.filter((d) => d.deviceId !== 'default').map((d) => option(d, choices.input)),
    )
    const systemOutput = h('option', { value: '', selected: !choices.output }, 'As in macOS Sound settings')
    output.replaceChildren(
      systemOutput,
      ...outputs.filter((d) => d.deviceId !== 'default').map((d) => option(d, choices.output)),
    )
    const count = devices?.input.channels ?? 1
    channelField.hidden = count < 2
    channel.replaceChildren(
      ...Array.from({ length: count }, (_, i) => String(i + 1)).map((n) =>
        h('option', { value: n, selected: devices?.input.channel === n }, `${n} only`),
      ),
      h('option', { value: 'mix', selected: devices?.input.channel === 'mix' }, 'All, mixed'),
    )
  }

  function disable(on) {
    for (const select of [input, channel, output]) select.disabled = on
  }

  return { el, show, disable }
}
