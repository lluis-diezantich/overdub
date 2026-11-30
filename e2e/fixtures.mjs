import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIR = 'e2e/.data/fixtures'

// A recording like the browser makes: raw captured samples, and a WebM whose audio is the captured
// audio starting 0.2 s in.
function files() {
  const capture = join(DIR, 'capture.f32')
  const recording = join(DIR, 'recording.webm')
  if (!existsSync(recording)) {
    mkdirSync(DIR, { recursive: true })
    const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args])
    ff('-f', 'lavfi', '-i', 'anoisesrc=d=6:c=pink:r=48000:a=0.1', '-ac', '1', '-f', 'f32le', capture)
    ff(
      ...['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:d=6.2'],
      ...['-f', 'f32le', '-ar', '48000', '-ac', '1', '-i', capture],
      ...['-af', 'adelay=200', '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libopus', recording],
    )
  }
  return { capture: readFileSync(capture), recording: readFileSync(recording) }
}

const id = () => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')

// Make a recording on a track the way the page does (start, send, finish) from timeline position `at`,
// and wait until it's converted. Recording on a track that has a take adds to that take.
export async function record(request, projectId, trackId, at) {
  const { capture, recording } = files()
  const res = await request.post(`/api/projects/${projectId}/takes`, {
    data: {
      ...{ trackId, recordStart: at, recordFrom: at, hasVideo: true, mediaStart: -0.2 },
      ...{ sampleRate: 48000, mimeType: 'video/webm' },
    },
  })
  const { takeId } = await res.json()
  const base = `/api/projects/${projectId}/takes/${takeId}`
  const headers = { 'Content-Type': 'application/octet-stream' }
  await request.post(`${base}/append/capture?at=0`, { data: capture, headers })
  await request.post(`${base}/append/recording?at=0`, { data: recording, headers })
  await request.post(`${base}/finish`)
  for (let i = 0; i < 100; i++) {
    const info = await (await request.get(base)).json()
    if (info.status === 'ready') return takeId
    if (info.status === 'error') throw new Error(info.error)
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('the recording was not converted in time')
}

// Create a project with `count` tracks, each with one converted take, through the API.
export async function projectWithTakes(request, count) {
  let project = await (await request.post('/api/projects', { data: { name: 'Fixture' } })).json()
  const tracks = Array.from({ length: count }, (_, i) => ({
    id: id(),
    name: `Part ${i + 1}`,
    muted: false,
    solo: false,
    volume: 1,
    gridSlot: i,
    activeTakeId: null,
    takes: [],
  }))
  const body = { ...project, tracks }
  project = await (await request.put(`/api/projects/${project.id}`, { data: body })).json()
  for (const track of tracks) await record(request, project.id, track.id, 0)
  return project.id
}

// A short stereo MP3 to import.
export function backingTrack() {
  const path = join(DIR, 'Backing track.mp3')
  if (!existsSync(path)) {
    mkdirSync(DIR, { recursive: true })
    execFileSync('ffmpeg', [
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:sample_rate=44100:duration=3'],
      ...['-ac', '2', '-b:a', '128k', path],
    ])
  }
  return path
}
