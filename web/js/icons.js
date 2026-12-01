// Small inline icons, drawn with the text colour.
const PATHS = {
  play: '<path d="M7 4.5v15l12.5-7.5z" fill="currentColor"/>',
  pause:
    '<rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor"/>',
  record: '<circle cx="12" cy="12" r="7" fill="currentColor"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
  // A metronome: body, pendulum and weight.
  click:
    '<path d="M8.5 3.5h7l3.5 17h-14z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 17l4.5-10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="14.6" cy="11.2" r="1.6" fill="currentColor"/>',
  // Four beats, the first one accented: a bar of clicks before recording.
  countIn:
    '<rect x="3.5" y="5" width="3" height="14" rx="1" fill="currentColor"/><rect x="9" y="10" width="3" height="9" rx="1" fill="currentColor"/><rect x="14.5" y="10" width="3" height="9" rx="1" fill="currentColor"/><rect x="20" y="10" width="3" height="9" rx="1" fill="currentColor" transform="translate(-1 0)"/>',
  // Headphones.
  monitor:
    '<path d="M4.5 15v-3a7.5 7.5 0 0 1 15 0v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><rect x="3.5" y="13.5" width="4" height="6.5" rx="1.5" fill="currentColor"/><rect x="16.5" y="13.5" width="4" height="6.5" rx="1.5" fill="currentColor"/>',
  // A bin.
  bin: '<path d="M5 7h14M10 4h4M7 7l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  warning:
    '<path d="M12 3.5 21.5 20h-19z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1.2" fill="currentColor"/>',
  add: '<path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  // An arrow going into a tray: the reverse of export.
  import:
    '<path d="M12 3.5v11M7.5 10 12 14.5 16.5 10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 13.5v5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  // An arrow leaving a tray.
  export:
    '<path d="M12 3.5v11M7.5 8 12 3.5 16.5 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 13.5v5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  settings:
    '<circle cx="12" cy="12" r="6.2" fill="none" stroke="currentColor" stroke-width="3.6" stroke-dasharray="3.1 1.76"/><circle cx="12" cy="12" r="4.4" fill="none" stroke="currentColor" stroke-width="1.8"/>',
}

export function icon(name) {
  const span = document.createElement('span')
  span.className = 'icon'
  span.setAttribute('aria-hidden', 'true')
  span.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20">${PATHS[name]}</svg>`
  return span
}

// Show `name` on an icon button and give it the matching accessible name and tooltip.
export function setIcon(button, name, label) {
  button.replaceChildren(icon(name))
  button.setAttribute('aria-label', label)
  button.title = label
}
