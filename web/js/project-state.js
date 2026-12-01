import { api } from './api.js'
import { History } from './history.js'
import { newId } from './ids.js'

const EDITABLE = [
  'revision',
  'name',
  'tempo',
  'timeSignature',
  'latencyAdjustMs',
  'preRollBars',
  'click',
  'monitor',
  'askBeforeDelete',
  'tracks',
]

export function editable(project) {
  const out = structuredClone(Object.fromEntries(EDITABLE.map((k) => [k, project[k]])))
  for (const track of out.tracks) for (const take of track.takes) delete take.info
  return out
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

export const historyKey = (projectId) => `overdub.history.${projectId}`

// Holds the open project and sends changes to the server one at a time, in order.
export class ProjectState {
  constructor(project, onChange) {
    this.data = project
    this.onChange = onChange
    this.queue = Promise.resolve()
    this.history = new History()
    this.restoreHistory()
  }

  // Undo history is kept in the browser, so it survives a reload. It only fits the project as it was
  // when stored: if the project has changed since (another window), it's dropped.
  get historyKey() {
    return historyKey(this.data.id)
  }

  restoreHistory() {
    try {
      // Kept under the app's old name before it was renamed.
      const kept = localStorage.getItem(this.historyKey) ?? localStorage.getItem(`takestack.history.${this.data.id}`)
      const stored = JSON.parse(kept)
      if (stored?.revision === this.data.revision) {
        this.history.past = stored.past
        this.history.future = stored.future
      }
    } catch {
      // Nothing usable stored.
    }
  }

  keepHistory() {
    const { past, future } = this.history
    for (let keep = past.length; ; keep = Math.floor(keep / 2)) {
      try {
        const value = { revision: this.data.revision, past: past.slice(past.length - keep), future }
        return localStorage.setItem(this.historyKey, JSON.stringify(value))
      } catch {
        // Too big for the browser's storage: keep fewer steps.
        if (keep === 0) return
      }
    }
  }

  // The editable project without its revision: what undo and redo go back and forth between.
  snapshot() {
    const { revision: _, ...rest } = editable(this.data)
    return rest
  }

  set(project) {
    this.data = project
    this.keepHistory()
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
      if (record) this.record(before)
    })
  }

  // An undo step for going back to `before`.
  record(before) {
    this.history.record(before)
    this.keepHistory()
  }

  // Add a track, worked out in the save queue so quick adds don't pick the same grid position. Resolves
  // to the track, or null if the project already has 8.
  async addTrack(fields = {}, options = {}) {
    let track = null
    await this.change((d) => {
      const t = { ...newTrack(d.tracks), ...fields }
      if (t.gridSlot < 0) return
      d.tracks.push(t)
      track = t
    }, options)
    return track
  }

  step(direction) {
    return this.run(async () => {
      const current = this.snapshot()
      const snapshot = direction === 'undo' ? this.history.undo(current) : this.history.redo(current)
      if (!snapshot) return false
      try {
        await this.save({ ...snapshot, revision: this.data.revision })
      } catch (e) {
        if (e.cause?.status !== 409) this.history.restore(direction, snapshot)
        this.keepHistory()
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
        // The steps recorded so far would undo the other window's changes too.
        this.history.clear()
        this.keepHistory()
        throw new Error('The project was changed in another window, so it was reloaded.', { cause: e })
      }
      throw e
    }
  }

  // Only redraws when something changed: conversions are checked every second.
  setTakeInfo(takeId, info) {
    const next = { ...info, id: undefined }
    let changed = false
    for (const track of this.data.tracks)
      for (const take of track.takes)
        if (take.id === takeId && JSON.stringify(take.info) !== JSON.stringify(next)) {
          take.info = next
          changed = true
        }
    if (changed) this.onChange(this.data)
  }
}
