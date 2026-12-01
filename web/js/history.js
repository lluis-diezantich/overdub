// Undo and redo of whole-project snapshots (only the parts the page edits).
export class History {
  constructor(limit = 200) {
    this.limit = limit
    this.past = []
    this.future = []
  }

  record(snapshot) {
    this.past.push(snapshot)
    if (this.past.length > this.limit) this.past.shift()
    this.future = []
  }

  clear() {
    this.past = []
    this.future = []
  }

  undo(current) {
    const snapshot = this.past.pop()
    if (snapshot) this.future.push(current)
    return snapshot ?? null
  }

  redo(current) {
    const snapshot = this.future.pop()
    if (snapshot) this.past.push(current)
    return snapshot ?? null
  }

  // Put back a step that couldn't be applied.
  restore(direction, snapshot) {
    if (direction === 'undo') {
      this.future.pop()
      this.past.push(snapshot)
    } else {
      this.past.pop()
      this.future.push(snapshot)
    }
  }

  get canUndo() {
    return this.past.length > 0
  }

  get canRedo() {
    return this.future.length > 0
  }
}
