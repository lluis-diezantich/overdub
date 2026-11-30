import { h } from './dom.js'

let open = null

export function closeMenu() {
  open?.remove()
  open = null
}

// A right-click menu at the pointer: items are { label, action, disabled }.
export function showMenu(event, items) {
  closeMenu()
  const menu = h(
    'ul.menu',
    { role: 'menu' },
    items.map((item) =>
      h(
        'li',
        h(
          'button',
          {
            role: 'menuitem',
            disabled: item.disabled,
            onclick: () => {
              closeMenu()
              item.action()
            },
          },
          item.label,
        ),
      ),
    ),
  )
  document.body.append(menu)
  const { innerWidth, innerHeight } = window
  const rect = menu.getBoundingClientRect()
  menu.style.left = `${Math.min(event.clientX, innerWidth - rect.width - 8)}px`
  menu.style.top = `${Math.min(event.clientY, innerHeight - rect.height - 8)}px`
  open = menu
  menu.querySelector('button:not(:disabled)')?.focus()
}

document.addEventListener('pointerdown', (e) => {
  if (open && !open.contains(e.target)) closeMenu()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMenu()
})
