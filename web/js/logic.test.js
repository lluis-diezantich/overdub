import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clickTimes, formatTime } from './music.js'
import { encodeWav } from './wav.js'
import { checkInput, checkOutput } from './devices.js'
import { browserFamily, browserName, calibrationTimes, judge } from './calibration.js'
import { editable, freeGridSlot, newId, newTrack } from './project-state.js'
import { pickMimeType, placement } from './recorder.js'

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

test('only the built-in microphone and headphone jack are accepted', () => {
  assert.equal(checkInput('MacBook Pro Microphone (Built-in)').level, 'ok')
  assert.equal(checkInput('AirPods Pro').level, 'blocked')
  assert.equal(checkInput('Scarlett 2i2 USB').level, 'blocked')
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
