import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clickTimes, formatTime } from './music.js'
import { encodeWav } from './wav.js'
import { channelFor, checkInput, checkOutput, devicesKey, isInterface } from './devices.js'
import { browserFamily, browserName, calibrationTimes, judge } from './calibration.js'
import { editable, freeGridSlot, newTrack } from './project-state.js'
import { newId } from './ids.js'
import { pickMimeType, placement, preRollFor } from './recorder.js'

const project = { tempo: 120, timeSignature: [4, 4] }

test('clicks include a count-in before zero and accent each bar', () => {
  const clicks = clickTimes(-2, 1, project)
  assert.deepEqual(
    clicks.map((c) => c.time),
    [-2, -1.5, -1, -0.5, 0, 0.5],
  )
  assert.deepEqual(
    clicks.map((c) => c.accent),
    [true, false, false, false, true, false],
  )
})

test('clicks start on the next beat', () => {
  assert.deepEqual(
    clickTimes(0.6, 2.1, project).map((c) => c.time),
    [1, 1.5, 2],
  )
})

test('times are shown as minutes and seconds', () => {
  assert.equal(formatTime(0), '0:00')
  assert.equal(formatTime(125.4), '2:05')
})

test('WAV files are 32-bit float with the samples in order', async () => {
  const blob = encodeWav([new Float32Array([0.5, -0.25]), new Float32Array([1])], 48000)
  const buf = await blob.arrayBuffer()
  const view = new DataView(buf)
  assert.equal(blob.type, 'audio/wav')
  assert.equal(buf.byteLength, 44 + 12)
  assert.equal(view.getUint16(20, true), 3)
  assert.equal(view.getUint32(24, true), 48000)
  assert.deepEqual([...new Float32Array(buf, 44)], [0.5, -0.25, 1])
})

test('the built-in microphone and headphone jack, and sound interfaces, are accepted', () => {
  assert.equal(checkInput('MacBook Pro Microphone (Built-in)').level, 'ok')
  assert.equal(checkInput('AirPods Pro').level, 'blocked')
  assert.equal(checkInput('Scarlett 2i2 USB').level, 'ok')
  assert.equal(checkInput('iPhone Microphone').level, 'blocked')
  assert.equal(checkOutput('Scarlett 2i2 USB').level, 'ok')
  assert.equal(checkInput('Fake Default Audio Input').level, 'unknown')
  assert.equal(checkOutput('External Headphones (Built-in)').level, 'ok')
  assert.equal(checkOutput('MacBook Air Speakers (Built-in)').level, 'speakers')
  assert.equal(checkOutput('Bose QC Bluetooth').level, 'blocked')
  assert.equal(checkOutput('').level, 'unknown')
})

test('calibration clicks are uneven but never closer than 0.45 s', () => {
  let i = 0
  const values = [0, 1, 0.5]
  const times = calibrationTimes(4, () => values[i++ % 3])
  assert.deepEqual(
    times.map((t) => +t.toFixed(3)),
    [0.6, 1.05, 1.7, 2.25],
  )
})

test('calibration results are judged on clicks found and consistency', () => {
  assert.equal(judge({ found: 16, clicks: 16, latencyMs: 21.3, spreadMs: 0.3 }).ok, true)
  assert.match(judge({ found: 16, clicks: 16, latencyMs: 21.3, spreadMs: 0.3 }).message, /21\.3 ms, very consistent/)
  assert.equal(judge({ found: 8, clicks: 16, latencyMs: 20, spreadMs: 0.1 }).ok, false)
  assert.equal(judge({ found: 16, clicks: 16, latencyMs: 20, spreadMs: 4 }).ok, false)
  assert.equal(judge({ found: 0, clicks: 16 }).ok, false)
})

test('calibrations are kept per browser family', () => {
  assert.equal(browserFamily('Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/145.0'), 'firefox')
  assert.equal(browserFamily('Mozilla/5.0 AppleWebKit Chrome/142.0.0.0 Safari/537.36'), 'chrome')
  assert.equal(browserFamily('Mozilla/5.0 Version/18.0 Safari/605.1.15'), 'other')
})

test('browser names are short', () => {
  assert.equal(browserName('Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/145.0'), 'Firefox 145')
  assert.equal(browserName('Mozilla/5.0 (Macintosh) AppleWebKit Chrome/142.0.0.0 Safari/537.36'), 'Chrome 142')
})

test('editable project drops server details and is a copy', () => {
  const p = {
    id: 'x',
    revision: 3,
    name: 'n',
    tempo: 100,
    timeSignature: [4, 4],
    latencyAdjustMs: 0,
    click: {},
    tracks: [{ takes: [{ id: 't', clips: [], info: { status: 'ready' } }] }],
  }
  const e = editable(p)
  assert.equal(e.id, undefined)
  assert.equal(e.tracks[0].takes[0].info, undefined)
  assert.equal(p.tracks[0].takes[0].info.status, 'ready')
})

test('new tracks get a free grid position and a valid id', () => {
  assert.equal(freeGridSlot([{ gridSlot: 0 }, { gridSlot: 2 }]), 1)
  assert.equal(freeGridSlot(Array.from({ length: 8 }, (_, i) => ({ gridSlot: i }))), -1)
  assert.match(newId(), /^[0-9a-f]{12}$/)
  assert.equal(newTrack([{ gridSlot: 0 }]).name, 'Track 2')
})

test('recording placement puts the count-in before the recording position', () => {
  // Capture started at context time 10; the timeline position 4 played 2 s later (count-in).
  assert.deepEqual(placement({ from: 4, captureStart: 10, playAt: 12 }), { recordStart: 2, recordFrom: 4 })
})

test('with a pre-roll, playback starts earlier but the take still begins at the playhead', () => {
  // One bar (2 s at 120 BPM) of pre-roll before position 6, starting at context time 10.
  assert.deepEqual(placement({ from: 6, playFrom: 4, captureStart: 10, playAt: 10 }), {
    recordStart: 4,
    recordFrom: 6,
  })
  const p = { tempo: 120, timeSignature: [4, 4], preRollBars: 1 }
  assert.equal(preRollFor(p, 6), 2)
  assert.equal(preRollFor(p, 0.5), 0.5)
  assert.equal(preRollFor({ ...p, preRollBars: 0 }, 6), 0)
  assert.equal(preRollFor({ ...p, preRollBars: 2 }, 6), 4)
})

test('recording format prefers WebM, then MP4', () => {
  assert.equal(
    pickMimeType(() => true),
    'video/webm;codecs=vp9,opus',
  )
  assert.equal(
    pickMimeType((t) => t === 'video/mp4'),
    'video/mp4',
  )
})

import {
  clipSchedule,
  gridLayout,
  gridTracks,
  isAudible,
  projectLength,
  takeTimeAt,
  videoCorrection,
} from './playback.js'

const clip = { start: 2, offset: 0.5, length: null }

test('a clip starting later waits, then plays to the end of the take', () => {
  assert.deepEqual(clipSchedule(clip, 10.5, 0), { delay: 2, offset: 0.5, length: 10 })
})

test('starting inside a clip skips into the take', () => {
  assert.deepEqual(clipSchedule(clip, 10.5, 5), { delay: 0, offset: 3.5, length: 7 })
  assert.deepEqual(clipSchedule({ ...clip, length: 4 }, 10.5, 5), { delay: 0, offset: 3.5, length: 1 })
})

test('a clip that has ended is not played', () => {
  assert.equal(clipSchedule(clip, 10.5, 12), null)
})

test('the video time follows the clip and is empty outside it', () => {
  assert.equal(takeTimeAt(clip, 10.5, 3), 1.5)
  assert.equal(takeTimeAt(clip, 10.5, 1.9), null)
  assert.equal(takeTimeAt(clip, 10.5, 12), null)
})

const take = (hasVideo = true, duration = 10) => ({
  id: 'k',
  clips: [{ start: 0, offset: 0, length: null }],
  info: { status: 'ready', hasVideo, duration },
})
const track = (id, fields = {}) => ({
  id,
  muted: false,
  solo: false,
  gridSlot: 0,
  activeTakeId: 'k',
  takes: [take()],
  ...fields,
})

test('mute and solo decide what is heard', () => {
  const tracks = [track('a'), track('b', { muted: true }), track('c')]
  assert.deepEqual(
    tracks.map((t) => isAudible(t, tracks)),
    [true, false, true],
  )
  tracks[2].solo = true
  assert.deepEqual(
    tracks.map((t) => isAudible(t, tracks)),
    [false, false, true],
  )
})

test('the grid shows audible tracks with video, in grid order', () => {
  const tracks = [
    track('a', { gridSlot: 2 }),
    track('b', { gridSlot: 0 }),
    track('c', { muted: true, gridSlot: 1 }),
    track('d', { gridSlot: 3, takes: [take(false)] }),
    track('e', { gridSlot: 4, takes: [{ ...take(), info: { status: 'processing' } }] }),
  ]
  assert.deepEqual(
    gridTracks(tracks).map((t) => t.id),
    ['b', 'a'],
  )
})

test('grid sizes for 1 to 8 tiles', () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
      const { cols, rows } = gridLayout(n)
      return `${cols}x${rows}`
    }),
    ['1x1', '2x1', '2x2', '2x2', '3x2', '3x2', '4x2', '4x2'],
  )
})

test('project length is the end of the last active clip', () => {
  const later = track('b', { takes: [{ ...take(true, 5), clips: [{ start: 8, offset: 1, length: null }] }] })
  assert.equal(projectLength({ tracks: [track('a'), later] }), 12)
})

test('small video drift is corrected by speed, large drift by seeking', () => {
  assert.deepEqual(videoCorrection(0.002), { seek: false, rate: 1 })
  assert.deepEqual(videoCorrection(0.02), { seek: false, rate: 0.96 })
  assert.deepEqual(videoCorrection(-0.04), { seek: false, rate: 1.05 })
  assert.equal(videoCorrection(0.2).seek, true)
})

import { dragClip, hitClip, peakBetween, rulerTicks, timeToX, xToTime, zoomAt } from './timeline.js'
import { History } from './history.js'

const view = { left: 10, pxPerSec: 50 }
const p100 = { tempo: 100, timeSignature: [4, 4], click: {} }

test('timeline positions convert between seconds and pixels', () => {
  assert.equal(timeToX(12, view), 100)
  assert.equal(xToTime(100, view), 12)
})

test('zooming keeps the time under the pointer in place and stays in range', () => {
  const zoomed = zoomAt(view, 2, 100)
  assert.equal(zoomed.pxPerSec, 100)
  assert.equal(xToTime(100, zoomed), 12)
  assert.equal(zoomAt(view, 1000, 0).pxPerSec, 800)
  assert.equal(zoomAt({ left: 0, pxPerSec: 50 }, 0.5, 100).left, 0)
})

test('the ruler numbers bars and adds beats when zoomed in', () => {
  const close = rulerTicks({ left: 0, pxPerSec: 50 }, 300, p100)
  assert.deepEqual(
    close.slice(0, 5).map((t) => [t.kind, t.label]),
    [
      ['bar', '1'],
      ['beat', null],
      ['beat', null],
      ['beat', null],
      ['bar', '2'],
    ],
  )
  const far = rulerTicks({ left: 0, pxPerSec: 5 }, 300, p100)
  assert.ok(far.every((t) => t.kind === 'bar'))
  // 2.4 s bars at 5 px/s are 12 px apart, so only every 4th bar is drawn.
  assert.deepEqual(
    far.slice(0, 3).map((t) => t.label),
    ['1', '5', '9'],
  )
})

const clip10 = { start: 2.4, offset: 1, length: null }

test('moving a take snaps its start to a beat, or not with Alt', () => {
  assert.equal(dragClip(clip10, 11, 'move', 1, { snap: true, project: p100 }).start, 3.6)
  assert.equal(dragClip(clip10, 11, 'move', 1, { snap: false, project: p100 }).start, 3.4)
  assert.equal(dragClip(clip10, 11, 'move', -10, { snap: false, project: p100 }).start, 0)
})

test('trimming the start keeps the end and cannot go before the take began', () => {
  const trimmed = dragClip(clip10, 11, 'trimStart', 1.2, { snap: true, project: p100 })
  assert.deepEqual(trimmed, { start: 3.6, offset: 2.2, length: 8.8 })
  const widest = dragClip(clip10, 11, 'trimStart', -5, { snap: false, project: p100 })
  assert.deepEqual(widest, { start: 1.4, offset: 0, length: 11 })
})

test('trimming the end stays within the take', () => {
  assert.equal(dragClip(clip10, 11, 'trimEnd', -2, { snap: false, project: p100 }).length, 8)
  assert.equal(dragClip(clip10, 11, 'trimEnd', 5, { snap: false, project: p100 }).length, 10)
  assert.ok(dragClip(clip10, 11, 'trimEnd', -50, { snap: false, project: p100 }).length > 0)
})

test('clicks near an edge trim, inside the take move', () => {
  const v = { left: 0, pxPerSec: 10 }
  const c = { start: 1, offset: 0, length: 5 }
  assert.equal(hitClip(c, null, 12, v), 'trimStart')
  assert.equal(hitClip(c, null, 58, v), 'trimEnd')
  assert.equal(hitClip(c, null, 30, v), 'move')
  assert.equal(hitClip(c, null, 80, v), null)
})

test('waveform peaks take the loudest value in each pixel', () => {
  const peaks = [0.1, 0.5, 0.2, 0.9]
  assert.equal(peakBetween(peaks, 100, 0, 0.02), 0.5)
  assert.equal(peakBetween(peaks, 100, 0.025, 0.026), 0.2)
  assert.equal(peakBetween(peaks, 100, 1, 2), 0)
})

test('undo and redo step through snapshots, and a new change clears redo', () => {
  const history = new History()
  history.record('a')
  history.record('b')
  assert.equal(history.undo('c'), 'b')
  assert.equal(history.undo('b'), 'a')
  assert.equal(history.undo('a'), null)
  assert.equal(history.redo('a'), 'b')
  history.record('b2')
  assert.equal(history.future.length, 0)
  assert.equal(history.undo('x'), 'b2')
})

test('a failed undo puts the step back', () => {
  const history = new History()
  history.record('a')
  const snapshot = history.undo('b')
  history.restore('undo', snapshot)
  assert.equal(history.future.length, 0)
  assert.equal(history.undo('b'), 'a')
})

import {
  clipIndexAt,
  clipWindow,
  fadeLength,
  joinNext,
  nextInTake,
  removeClip,
  restoreWhole,
  splitClip,
} from './edits.js'

// Pieces without their ids, to compare positions.
const plain = (clips) => clips.map(({ id: _, ...c }) => c)
import { dragLoop, firstSegment, hitLoop, makeLoop, nextSegment, positionAt, unrolled } from './loop.js'

const whole = [{ start: 2, offset: 1, length: null }]

test('splitting a take makes two pieces that play the same as before', () => {
  const pieces = splitClip([{ ...whole[0], id: 'aaaaaaaaaaaa' }], 0, 5, 11)
  assert.deepEqual(plain(pieces), [
    { start: 2, offset: 1, length: 3 },
    { start: 5, offset: 4, length: null },
  ])
  // The left part stays the same piece; the right part is a new one.
  assert.equal(pieces[0].id, 'aaaaaaaaaaaa')
  assert.match(pieces[1].id, /^[0-9a-f]{12}$/)
  assert.notEqual(pieces[1].id, pieces[0].id)
  assert.equal(splitClip(whole, 0, 2.01, 11), null)
  assert.equal(clipIndexAt(pieces, 11, 6), 1)
  assert.equal(clipIndexAt(pieces, 11, 1), -1)
})

test('pieces can be deleted and joined back, filling what was cut out', () => {
  const pieces = splitClip(splitClip(whole, 0, 5, 11), 1, 8, 11)
  assert.equal(pieces.length, 3)
  const gap = removeClip(pieces, 1)
  assert.deepEqual(plain(gap), [
    { start: 2, offset: 1, length: 3 },
    { start: 8, offset: 7, length: null },
  ])
  assert.equal(nextInTake(gap, 1), -1)
  assert.deepEqual(plain(joinNext(gap, 0, 11)), [{ start: 2, offset: 1, length: null }])
  assert.equal(joinNext(gap, 0, 11)[0].id, gap[0].id)
})

test('joining keeps the first piece where it was moved to', () => {
  const moved = [
    { start: 10, offset: 4, length: 2 },
    { start: 0, offset: 1, length: 3 },
  ]
  assert.equal(nextInTake(moved, 1), 0)
  assert.deepEqual(joinNext(moved, 1, 11), [{ start: 0, offset: 1, length: 5 }])
})

test('restoring uses the original placement, or keeps the first piece in place', () => {
  const pieces = [
    { start: 3, offset: 1.5, length: 1 },
    { start: 6, offset: 4, length: 1 },
  ]
  assert.deepEqual(plain(restoreWhole(pieces, { start: 2, offset: 1, length: null })), whole)
  assert.match(restoreWhole(pieces, null)[0].id, /^[0-9a-f]{12}$/)
  assert.deepEqual(plain(restoreWhole(pieces, null)), [{ start: 1.5, offset: 0, length: null }])
  assert.deepEqual(plain(restoreWhole([{ start: 0.5, offset: 2, length: 1 }], null)), [
    { start: 0, offset: 1.5, length: null },
  ])
})

test('only the part of a clip inside a window is played', () => {
  const clip = { start: 2, offset: 1, length: 4 }
  assert.deepEqual(clipWindow(clip, 11, 3, 5), { delay: 0, offset: 2, length: 2 })
  assert.deepEqual(clipWindow(clip, 11, 0, 3), { delay: 2, offset: 1, length: 1 })
  assert.equal(clipWindow(clip, 11, 6, 9), null)
  assert.deepEqual(clipWindow(clip, 11, 5, Infinity), { delay: 0, offset: 4, length: 1 })
})

test('fades are 5 ms, or half of a very short piece', () => {
  assert.equal(fadeLength(2), 0.005)
  assert.equal(fadeLength(0.004), 0.002)
})

test('loops are made by dragging either way and snap to beats', () => {
  assert.deepEqual(makeLoop(3.1, 1.3, { snap: true, project: p100 }), { start: 1.2, end: 3 })
  assert.deepEqual(makeLoop(1, 1.05, { snap: false, project: p100 }), { start: 1, end: 1.25 })
  const loop = { start: 1.2, end: 3 }
  assert.deepEqual(dragLoop(loop, 'move', 1.3, { snap: true, project: p100 }), { start: 2.4, end: 4.2 })
  assert.deepEqual(dragLoop(loop, 'end', -5, { snap: false, project: p100 }), { start: 1.2, end: 1.45 })
  const v = { left: 0, pxPerSec: 10 }
  assert.equal(hitLoop(loop, 12, v), 'start')
  assert.equal(hitLoop(loop, 20, v), 'move')
  assert.equal(hitLoop(null, 20, v), null)
})

test('looped playback goes back to the loop start at its end', () => {
  const loop = { start: 2, end: 4 }
  const first = firstSegment(1, 10, loop)
  assert.deepEqual(first, { at: 10, from: 1, to: 4 })
  const second = nextSegment(first, loop)
  assert.deepEqual(second, { at: 13, from: 2, to: 4 })
  const segments = [first, second]
  assert.equal(positionAt(segments, 9), 1)
  assert.equal(positionAt(segments, 12.5), 3.5)
  assert.equal(positionAt(segments, 13.5), 2.5)
  assert.deepEqual(firstSegment(5, 10, loop).to, Infinity)
})

import { pieces } from './playback.js'

test('splitting and joining keep a borrowed piece pointing at its take', () => {
  const durations = { a: 10, b: 4 }
  const duration = (c) => durations[c.take ?? 'b']
  const clips = [
    { start: 0, offset: 0, length: 2, take: 'a' },
    { start: 2, offset: 0, length: null },
    { start: 6, offset: 6, length: null, take: 'a' },
  ]
  const split = splitClip(clips, 2, 7, duration)
  assert.deepEqual(plain(split.slice(2)), [
    { start: 6, offset: 6, length: 1, take: 'a' },
    { start: 7, offset: 7, length: null, take: 'a' },
  ])
  // Only pieces of the same recording join: the first piece joins the last, not the one in between.
  assert.equal(nextInTake(clips, 0), 2)
  assert.equal(nextInTake(clips, 1), -1)
  assert.deepEqual(plain(joinNext(clips, 0, duration)), [
    { start: 0, offset: 0, length: null, take: 'a' },
    { start: 2, offset: 0, length: null },
  ])
})

test('a take plays pieces from each of its recordings once they are ready', () => {
  const ready = (id, duration) => ({ id, clips: [], info: { status: 'ready', duration, hasVideo: true } })
  const old = ready('a', 10)
  const punch = {
    id: 'b',
    clips: [
      { start: 0, offset: 0, length: 2, take: 'a' },
      { start: 2, offset: 0, length: null },
    ],
    info: { status: 'processing', duration: null },
  }
  const t = { activeTakeId: 'b', takes: [old, punch] }
  assert.deepEqual(
    pieces(t).map((p) => p.source.id),
    ['a'],
  )
  punch.info = { status: 'ready', duration: 2, hasVideo: true }
  assert.deepEqual(
    pieces(t).map((p) => [p.source.id, p.duration]),
    [
      ['a', 10],
      ['b', 2],
    ],
  )
})

import { StreamUpload } from './uploader.js'

const bytes = (...values) => new Uint8Array(values)

test('a recording is sent in order, in pieces of at least the minimum size', async () => {
  const sent = []
  const upload = new StreamUpload(async (at, blob) => sent.push([at, blob.size]), { minBytes: 4 })
  upload.push(bytes(1, 2))
  upload.push(bytes(3, 4, 5))
  upload.push(bytes(6))
  await upload.finish()
  assert.deepEqual(sent, [
    [0, 5],
    [5, 1],
  ])
})

test('a failed piece is retried, and one the server already has counts as sent', async () => {
  let calls = 0
  const sent = []
  const upload = new StreamUpload(
    async (at, blob) => {
      calls++
      if (calls === 1) throw Object.assign(new Error('offline'), { status: 0 })
      if (calls === 2) throw Object.assign(new Error('have it'), { status: 409, data: { size: at + blob.size } })
      sent.push(at)
    },
    { wait: async () => {} },
  )
  upload.push(bytes(1, 2))
  upload.push(bytes(3))
  await upload.finish()
  assert.equal(calls, 3)
  assert.deepEqual(sent, [2])
})

test('a piece that can never be sent is reported when finishing', async () => {
  const upload = new StreamUpload(
    async () => {
      throw Object.assign(new Error('not recording'), { status: 400 })
    },
    { wait: async () => {} },
  )
  upload.push(bytes(1))
  await assert.rejects(upload.finish(), /not recording/)
})

import { dropPiece, dropTake, placePiece, usedBy, versions } from './takes.js'

const trackWithRecordings = () => ({
  activeTakeId: 'a',
  takes: [
    {
      id: 'a',
      clips: [
        { id: '1', start: 0 },
        { id: '2', start: 8, take: 'b' },
      ],
    },
    { id: 'b', clips: [{ id: '3', start: 8 }] },
  ],
})

test('a recording added to a take is a source, not a take of its own', () => {
  const track = trackWithRecordings()
  assert.deepEqual(
    versions(track).map((k) => k.id),
    ['a'],
  )
  assert.equal(usedBy(track, 'b'), true)
  assert.equal(usedBy(track, 'a'), false)
})

test('deleting the last piece from a recording lets the recording go', () => {
  const track = trackWithRecordings()
  dropPiece(track, 'a', '2')
  assert.deepEqual(
    track.takes.map((k) => k.id),
    ['a'],
  )
  dropPiece(track, 'a', '1')
  assert.deepEqual(track.takes, [])
  assert.equal(track.activeTakeId, null)
})

test('deleting a take takes the recordings only it uses with it', () => {
  const track = trackWithRecordings()
  dropTake(track, 'a')
  assert.deepEqual(track.takes, [])
})

test('unlooped time maps onto the loop each time round', () => {
  const loop = { start: 2, end: 4 }
  assert.deepEqual(unrolled(1, 7, loop), [
    { from: 1, to: 4, shift: 0 },
    { from: 2, to: 4, shift: 2 },
    { from: 2, to: 3, shift: 4 },
  ])
  assert.deepEqual(unrolled(5, 5.5, loop), [{ from: 3, to: 3.5, shift: 2 }])
  assert.deepEqual(unrolled(0, 3, null), [{ from: 0, to: 3, shift: 0 }])
  // The beat on the loop's start is clicked each time round, the one on its end never.
  const times = unrolled(1, 7, loop).flatMap(({ from, to, shift }) =>
    clickTimes(from, to, project).map((c) => c.time + shift),
  )
  assert.deepEqual(times, [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5])
})

test('deleting a version lets go of the recordings behind it, however deep', () => {
  // O borrows from R1; V0 is a copy of O; V1 doesn't use O.
  const track = {
    activeTakeId: 'V1',
    takes: [
      {
        id: 'O',
        clips: [
          { id: '1', start: 0 },
          { id: '2', start: 4, take: 'R1' },
        ],
      },
      { id: 'R1', clips: [{ id: '3', start: 4 }] },
      { id: 'V0', clips: [{ id: '4', start: 0, take: 'O' }] },
      { id: 'R2', clips: [{ id: '5', start: 0 }] },
      { id: 'V1', clips: [{ id: '6', start: 0, take: 'R2' }] },
    ],
  }
  dropTake(track, 'V0')
  assert.deepEqual(
    track.takes.map((k) => k.id),
    ['R2', 'V1'],
  )
  assert.equal(track.activeTakeId, 'V1')
})

test('deleting the version shown shows its neighbour', () => {
  const take = (id) => ({ id, clips: [{ id: `${id}1`, start: 0 }] })
  const track = { activeTakeId: 'b', takes: [take('a'), take('b'), take('c')] }
  dropTake(track, 'b')
  assert.equal(track.activeTakeId, 'c')
  dropTake(track, 'c')
  assert.equal(track.activeTakeId, 'a')
  dropTake(track, 'missing')
  assert.equal(track.activeTakeId, 'a')
})

test('a piece put on another track brings its recording along', () => {
  const empty = { activeTakeId: null, takes: [] }
  placePiece(empty, 'r', { start: 2, offset: 1, length: 3, id: 'p' })
  assert.equal(empty.activeTakeId, 'r')
  assert.deepEqual(empty.takes, [{ id: 'r', clips: [{ start: 2, offset: 1, length: 3, id: 'p' }] }])

  const track = { activeTakeId: 'a', takes: [{ id: 'a', clips: [{ id: '1', start: 0, offset: 0, length: null }] }] }
  placePiece(track, 'r', { start: 8, offset: 1, length: 3, id: 'p' })
  assert.deepEqual(
    track.takes.find((k) => k.id === 'a').clips.map((c) => [c.start, c.take ?? null]),
    [
      [0, null],
      [8, 'r'],
    ],
  )
  // The recording is a hidden source of the track's take, not a take of its own.
  assert.deepEqual(
    versions(track).map((k) => k.id),
    ['a'],
  )
  // A piece of the take's own recording needs nothing new.
  placePiece(track, 'a', { start: 20, offset: 0, length: 1, id: 'q' })
  assert.equal(track.takes.length, 2)
  assert.equal(track.takes[0].clips.at(-1).take, undefined)
})

test('an interface records its first input unless another is chosen; a stereo microphone both mixed', () => {
  const none = { channels: {} }
  assert.equal(channelFor(none, 'a', 1, 'Scarlett 2i2 USB'), 'mix')
  assert.equal(channelFor(none, 'a', 2, 'Scarlett 2i2 USB'), '1')
  assert.equal(channelFor(none, 'a', 2, 'Some stereo mic'), 'mix')
  assert.equal(channelFor({ channels: { a: '2' } }, 'a', 2, 'Scarlett 2i2 USB'), '2')
  // A choice the device can't give any more falls back.
  assert.equal(channelFor({ channels: { a: '4' } }, 'a', 2, 'Scarlett 2i2 USB'), '1')
  assert.equal(isInterface('Scarlett Solo USB'), true)
  assert.equal(isInterface('MacBook Pro Microphone'), false)
  assert.equal(devicesKey('', 'Scarlett 2i2 USB'), 'Default input | Scarlett 2i2 USB')
})
