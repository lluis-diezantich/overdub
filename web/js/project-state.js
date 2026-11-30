import { api } from './api.js'
import { History } from './history.js'

const EDITABLE = ['revision', 'name', 'tempo', 'timeSignature', 'latencyAdjustMs', 'click', 'tracks']

export function editable(project) {
  const out = structuredClone(Object.fromEntries(EDITABLE.map((k) => [k, project[k]])))
  for (const track of out.tracks) for (const take of track.takes) delete take.info
  return out
}

export function newId() {
  return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function freeGridSlot(tracks) {
  const used = new Set(tracks.map((t) => t.gridSlot))
  for (let i = 0; i < 8; i++) if (!used.has(i)) return i
  return -1
}

export function newTrack(tracks) {
  return {
    id: newId(),
    name: `Track ${tracks.length + 1}`,
    muted: false,
    solo: false,
    volume: 1,
    gridSlot: freeGridSlot(tracks),
    activeTakeId: null,
    takes: [],
  }
}

// Holds the open project and sends changes to the server one at a time, in order.
export class ProjectState {
  constructor(project, onChange) {
    this.data = project
    this.onChange = onChange
    this.queue = Promise.resolve()
    this.history = new History()
  }

  // The editable project without its revision: what undo and redo go back and forth between.
  snapshot() {
    const { revision: _, ...rest } = editable(this.data)
    return rest
  }

  set(project) {
    this.data = project
    this.onChange(project)
  }

  run(task) {
    const result = this.queue.then(task)
    this.queue = result.catch(() => {})
    return result
  }

  change(mutate, { record = true } = {}) {
    return this.run(async () => {
      const before = this.snapshot()
      const body = editable(this.data)
      mutate(body)
      const { revision: _, ...after } = body
      if (JSON.stringify(after) === JSON.stringify(before)) return
      await this.save(body)
      if (record) this.history.record(before)
    })
  }

  step(direction) {
    return this.run(async () => {
      const current = this.snapshot()
      const snapshot = direction === 'undo' ? this.history.undo(current) : this.history.redo(current)
      if (!snapshot) return false
      try {
        await this.save({ ...snapshot, revision: this.data.revision })
      } catch (e) {
        this.history.restore(direction, snapshot)
        throw e
      }
      return true
    })
  }

  async save(body) {
    try {
      this.set(await api.saveProject(this.data.id, body))
    } catch (e) {
      if (e.status === 409) {
        this.set(e.data.project)
        throw new Error('The project was changed in another window, so it was reloaded.', { cause: e })
      }
      throw e
    }
  }

  takeInfo(takeId) {
    for (const track of this.data.tracks) for (const take of track.takes) if (take.id === takeId) return take.info
    return null
  }

  setTakeInfo(takeId, info) {
    for (const track of this.data.tracks)
      for (const take of track.takes) if (take.id === takeId) take.info = { ...info, id: undefined }
    this.onChange(this.data)
  }
}
