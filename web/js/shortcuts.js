import { h } from './dom.js'

const SHORTCUTS = [
  [
    'Transport',
    [
      ['Space', 'Play or pause; stop recording'],
      ['R', 'Record on the selected track (round the loop if it’s on)'],
      ['Enter', 'Go to the start (of the loop, if it’s on)'],
      ['Click the ruler', 'Move the playhead'],
    ],
  ],
  [
    'Loop',
    [
      ['Drag on the ruler', 'Make a loop (Option: without snapping to beats)'],
      ['L', 'Turn the loop on or off'],
      ['Click the loop', 'Turn it on or off'],
      ['Double-click the loop', 'Remove it'],
    ],
  ],
  [
    'Editing',
    [
      ['T', 'Split the selected tracks at the playhead'],
      ['Delete', 'Delete the selected pieces'],
      ['Shift+click', 'Select more tracks or pieces'],
      ['⌘A', 'Select every track and piece'],
      ['Drag a piece / its edges', 'Move it, also onto another track / trim it (Option: without snapping)'],
      ['⌘C / ⌘V', 'Copy the selected pieces / paste them at the playhead, on the selected track'],
      ['⌘D', 'Duplicate the selected pieces, straight after them'],
      ['Right-click a piece', 'Split, delete, join, copy, duplicate, paste, restore'],
      ['⌘Z / ⇧⌘Z', 'Undo / redo'],
    ],
  ],
  [
    'View',
    [
      ['Z', 'Zoom to fit the whole project'],
      ['Pinch, or ⌘ + scroll', 'Zoom in and out'],
      ['Sideways or Shift + scroll', 'Scroll the timeline'],
    ],
  ],
  [
    'Knobs',
    [
      ['Drag up or down', 'Turn (Shift: finely)'],
      ['Double-click', 'Back to the default'],
    ],
  ],
  ['This list', [['?', 'Show or hide it; Esc closes it']]],
]

let dialog = null

// The overlay listing the keyboard shortcuts and gestures.
export function toggleShortcuts() {
  if (dialog?.open) return dialog.close()
  dialog ??= h(
    'dialog.shortcuts',
    { onclick: (e) => e.target === dialog && dialog.close() },
    h('h2', 'Shortcuts'),
    h(
      'div.shortcut-groups',
      SHORTCUTS.map(([title, rows]) =>
        h(
          'section',
          h('h3', title),
          h(
            'dl',
            rows.flatMap(([keys, what]) => [h('dt', keys), h('dd', what)]),
          ),
        ),
      ),
    ),
    h('button.small', { onclick: () => dialog.close() }, 'Close'),
  )
  if (!dialog.isConnected) document.body.append(dialog)
  dialog.showModal()
}
