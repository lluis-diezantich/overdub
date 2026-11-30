import { test } from 'node:test'
import assert from 'node:assert/strict'
import { barLength, position, snapToBeat } from './music.js'

const project = { tempo: 120, timeSignature: [4, 4] }

test('bar length follows tempo and time signature', () => {
  assert.equal(barLength(project), 2)
  assert.equal(barLength({ tempo: 120, timeSignature: [6, 8] }), 1.5)
})

test('position counts bars and beats from 1', () => {
  assert.deepEqual(position(0, project), { bar: 1, beat: 1 })
  assert.deepEqual(position(2.5, project), { bar: 2, beat: 2 })
  assert.deepEqual(position(1.5, project), { bar: 1, beat: 4 })
})

test('snapping goes to the nearest beat and never below zero', () => {
  assert.equal(snapToBeat(1.2, project), 1)
  assert.equal(snapToBeat(1.3, project), 1.5)
  assert.equal(snapToBeat(-0.4, project), 0)
})
