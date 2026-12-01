// h('button.big', { onclick }, 'Record') → <button class="big">Record</button>
export function h(spec, attrs = {}, ...children) {
  const [tag, ...classes] = spec.split('.')
  const el = document.createElement(tag || 'div')
  if (classes.length) el.className = classes.join(' ')
  if (attrs instanceof Node || typeof attrs !== 'object' || Array.isArray(attrs)) {
    children.unshift(attrs)
    attrs = {}
  }
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
    else if (key === 'dataset') Object.assign(el.dataset, value)
    else if (key in el && typeof value !== 'string') el[key] = value
    else el.setAttribute(key, value === true ? '' : value)
  }
  el.append(...children.flat().filter((c) => c != null && c !== false))
  return el
}

export function formatDate(iso) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function toast(message, kind = 'info') {
  const el = h(`div.toast.${kind}`, { role: 'status' }, message)
  document.body.append(el)
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3000)
}

// A render for `el` that waits while someone is typing in one of its fields or turning one of its knobs,
// since redrawing would replace what they're using; it runs once they're done.
export function renderWhenIdle(el, render) {
  let pending = false
  const busy = () =>
    el.querySelector('.knob.active, .dragging') ||
    (el.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox])'))
  const retry = () => setTimeout(() => pending && !busy() && run())
  const run = () => {
    pending = busy()
    if (!pending) render()
  }
  el.addEventListener('focusout', retry)
  el.addEventListener('pointerup', retry)
  return run
}
