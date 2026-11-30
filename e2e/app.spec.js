import { readdirSync, statSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { backingTrack, projectWithTakes } from './fixtures.mjs'

test('record a take and see it converted', async ({ page }) => {
  page.on('pageerror', (e) => console.log('page error:', e.message))
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await expect(page).toHaveURL(/#\/project\//)

  const record = page.getByRole('button', { name: 'Record' })
  await expect(record).toBeEnabled()
  await page.keyboard.press('r')
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()
  // Record about 4.5 s. Before stopping, the audio and video are already on the server's disk.
  await page.waitForTimeout(4500)
  const projectId = page.url().split('/').pop()
  const takesDir = `e2e/.data/projects/${projectId}/takes`
  const [takeId] = readdirSync(takesDir)
  expect(statSync(`${takesDir}/${takeId}/capture.f32`).size).toBeGreaterThan(3 * 48000 * 4)
  expect(statSync(`${takesDir}/${takeId}/original.webm`).size).toBeGreaterThan(0)
  await page.keyboard.press(' ')

  await expect(page.locator('.track')).toHaveAttribute('data-state', 'ready', { timeout: 30_000 })
  await expect(page.locator('.grid .tile')).toHaveCount(1)

  await page.reload()
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'ready')
})

test('projects can be renamed and deleted', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await page.getByLabel('Project name').fill('Bass line')
  await page.getByLabel('Project name').press('Enter')
  await page.getByRole('link', { name: '← Projects' }).click()
  await expect(page.getByRole('link', { name: 'Bass line' })).toBeVisible()
  page.once('dialog', (d) => d.accept())
  await page.locator('li', { hasText: 'Bass line' }).getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByRole('link', { name: 'Bass line' })).toHaveCount(0)
})

test('takes play together with their videos in step', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  await page.goto(`/#/project/${projectId}`)
  const tiles = page.locator('.grid .tile')
  await expect(tiles).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Play' })).toBeEnabled()

  await page.keyboard.press(' ')
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  await page.waitForTimeout(2500)
  const drifts = await tiles.evaluateAll((els) =>
    els.map((el) => Math.abs(el.querySelector('video:not([hidden])').currentTime - Number(el.dataset.expected))),
  )
  for (const drift of drifts) expect(drift).toBeLessThan(0.1)
  await expect(page.locator('.clock')).not.toHaveText('0:00')

  const first = page.locator('.track').first()
  await first.getByRole('button', { name: 'M' }).click()
  await expect(tiles).toHaveCount(1)
  await first.getByRole('button', { name: 'M' }).click()
  await page.locator('.track').nth(1).getByRole('button', { name: 'S' }).click()
  await expect(tiles).toHaveCount(1)
  await expect(page.locator('.grid .label')).toHaveText('Part 2')

  await page.keyboard.press(' ')
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible()
  await page.reload()
  await expect(tiles).toHaveCount(1)
})

test('recording a new track plays the earlier one alongside', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  await page.goto(`/#/project/${projectId}`)
  await page.getByRole('button', { name: 'Add track' }).click()
  await expect(page.locator('.track.selected')).toHaveAttribute('data-state', 'empty')
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()

  await page.keyboard.press('r')
  // The first take plays while recording.
  await page.waitForTimeout(3500)
  const playing = await page.locator('.grid .tile video').evaluate((v) => !v.paused && v.currentTime > 0.3)
  expect(playing).toBe(true)
  await page.keyboard.press(' ')

  await expect(page.locator('.grid .tile')).toHaveCount(2, { timeout: 30_000 })
  await expect(page.locator('.clock')).toHaveText('0:00')
})

test('move and trim takes on the timeline, with undo and redo', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const clip = async () => (await (await request.get(`/api/projects/${projectId}`)).json()).tracks[0].takes[0]?.clips[0]
  await page.goto(`/#/project/${projectId}`)
  const canvas = page.locator('.lanes canvas')
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'ready')
  // The device warnings appear once the camera is open and move the timeline down: wait for them.
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const box = await canvas.boundingBox()
  const lane = box.y + 28 + 38
  const drag = async (from, to) => {
    await page.mouse.move(box.x + from, lane)
    await page.mouse.down()
    await page.mouse.move(box.x + to, lane, { steps: 5 })
    await page.mouse.up()
  }

  // 40 px per second; at 100 BPM a beat is 0.6 s. Moving by 2 s snaps to 1.8 s.
  await drag(120, 200)
  await expect.poll(clip).toMatchObject({ start: 1.8, offset: 0, length: null })

  // The end is at 7.8 s (312 px). Pulling it back 1 s snaps the end to 6.6 s.
  await drag(311, 271)
  await expect.poll(clip).toMatchObject({ start: 1.8, length: 4.8 })

  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(clip).toMatchObject({ start: 1.8, length: null })
  const redone = page.waitForResponse((r) => r.request().method() === 'PUT')
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await redone
  await expect.poll(clip).toMatchObject({ length: 4.8 })
  // Wait until the page itself shows the redone (trimmed, 4.8 s) take before picking it.
  await expect(page.locator('.track')).toHaveAttribute('title', /^0:05/)

  await page.mouse.click(box.x + 150, lane)
  await page.keyboard.press('Delete')
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'empty')
  await page.keyboard.press('ControlOrMeta+z')
  // The trimmed take is 4.8 s long.
  await expect(page.locator('.track')).toHaveAttribute('title', /^0:05/)

  // Clicking the ruler moves the playhead.
  await page.mouse.click(box.x + 200, box.y + 10)
  await expect(page.locator('.clock')).toHaveText('0:05')
})

test('export the split-screen video and the audio', async ({ page, request }) => {
  // Encoding 1080p video is slow on CI machines.
  test.setTimeout(300_000)
  const projectId = await projectWithTakes(request, 2)
  await page.goto(`/#/project/${projectId}`)
  await expect(page.locator('.grid .tile')).toHaveCount(2)

  await page.getByRole('button', { name: 'Export', exact: true }).click()
  await page.getByRole('button', { name: 'Export video' }).click()
  const status = page.locator('.export-status')
  await expect(status).toContainText('Done:', { timeout: 120_000 })
  const href = await status.getByRole('link').getAttribute('href')
  const video = await request.get(href)
  expect(video.status()).toBe(200)
  expect(video.headers()['content-type']).toBe('video/mp4')

  await page.getByRole('button', { name: 'Export audio' }).click()
  await expect(status).toContainText(/Done: .*\.wav/, { timeout: 60_000 })
  await expect(page.locator('.exports li')).toHaveCount(2)

  // Separate tracks: one file per track.
  await page.getByLabel('Separate tracks').check()
  await page.getByRole('button', { name: 'Export audio' }).click()
  await expect(status.getByRole('link')).toHaveCount(2, { timeout: 60_000 })
  await expect(status).toContainText('- Part 1.wav')
  await page.getByRole('button', { name: 'Export video' }).click()
  await expect(status).toContainText('- Part 2.mp4', { timeout: 180_000 })
  await expect(status.getByRole('link')).toHaveCount(2)
  await expect(page.locator('.exports li')).toHaveCount(6)
})

test('import an audio file as a new track, and undo it', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await page.locator('input[type=file]').setInputFiles(backingTrack())
  const track = page.locator('.track', { has: page.locator('input[value="Backing track"]') })
  await expect(track).toHaveAttribute('data-state', 'ready', { timeout: 30_000 })
  await expect(track).toHaveAttribute('title', /^0:03/)
  // Audio only: nothing in the video grid, but it can be played.
  await expect(page.locator('.grid .tile')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Play' })).toBeEnabled()

  // Changing the tempo now warns that takes won't follow; saying no keeps it.
  page.once('dialog', (d) => d.dismiss())
  await page.getByLabel('Tempo').fill('120')
  await page.getByLabel('Tempo').press('Tab')
  await expect(page.getByLabel('Tempo')).toHaveValue('100')

  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.locator('.track')).toHaveCount(0)
})

test('split a take, delete and join pieces, and loop playback', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const clips = async () => (await (await request.get(`/api/projects/${projectId}`)).json()).tracks[0].takes[0].clips
  await page.goto(`/#/project/${projectId}`)
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'ready')
  // The device warnings appear once the camera is open and move the timeline down: wait for them.
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  const canvas = page.locator('.lanes canvas')
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const box = await canvas.boundingBox()
  const lane = box.y + 28 + 38
  // Pick a menu item and wait until the page has the saved project back.
  const menu = async (x, item) => {
    await page.mouse.click(box.x + x, lane, { button: 'right' })
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT')
    await page.getByRole('menuitem', { name: item }).click()
    await saved
  }

  // 40 px per second: right-clicking at 2.5 s splits on the beat at 2.4 s.
  await menu(100, 'Split here')
  await expect.poll(clips).toEqual([
    { start: 0, offset: 0, length: 2.4 },
    { start: 2.4, offset: 2.4, length: null },
  ])
  await menu(200, 'Delete this piece')
  await expect.poll(clips).toEqual([{ start: 0, offset: 0, length: 2.4 }])
  const undone = page.waitForResponse((r) => r.request().method() === 'PUT')
  await page.keyboard.press('ControlOrMeta+z')
  await undone
  await expect.poll(clips).toHaveLength(2)
  await menu(40, 'Join with next piece')
  await expect.poll(clips).toEqual([{ start: 0, offset: 0, length: null }])

  // Dragging on the ruler from 1 s to 3 s makes a loop from 1.2 s to 3 s; playback stays inside it.
  await page.mouse.move(box.x + 40, box.y + 10)
  await page.mouse.down()
  await page.mouse.move(box.x + 120, box.y + 10, { steps: 5 })
  await page.mouse.up()
  await expect(canvas).toHaveAttribute('data-loop', 'on')
  await page.keyboard.press(' ')
  await page.waitForTimeout(3500)
  const seconds = await page.locator('.clock').textContent()
  expect(['0:01', '0:02', '0:03']).toContain(seconds)
  await page.keyboard.press(' ')

  // One click on the loop turns it off and on; a double-click removes it.
  await page.mouse.click(box.x + 84, box.y + 10)
  await expect(canvas).toHaveAttribute('data-loop', 'off')
  await page.mouse.click(box.x + 84, box.y + 10)
  await expect(canvas).toHaveAttribute('data-loop', 'on')
  await page.mouse.dblclick(box.x + 84, box.y + 10)
  await expect(canvas).toHaveAttribute('data-loop', 'none')
})

test('T splits at the playhead and Delete removes the clicked piece', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const clips = async () => (await (await request.get(`/api/projects/${projectId}`)).json()).tracks[0].takes[0]?.clips
  await page.goto(`/#/project/${projectId}`)
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'ready')
  // The device warnings appear once the camera is open and move the timeline down: wait for them.
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  const canvas = page.locator('.lanes canvas')
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const box = await canvas.boundingBox()
  const lane = box.y + 28 + 38
  // Press a key and wait until the page has the saved project back.
  const press = async (key) => {
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT')
    await page.keyboard.press(key)
    await saved
  }

  // Move the playhead to 2 s (80 px), then split there: no snapping, it's exactly where the playhead is.
  await page.mouse.click(box.x + 80, box.y + 10)
  await press('t')
  expect(await clips()).toEqual([
    { start: 0, offset: 0, length: 2 },
    { start: 2, offset: 2, length: null },
  ])

  await page.mouse.click(box.x + 40, lane)
  await press('Delete')
  expect(await clips()).toEqual([{ start: 2, offset: 2, length: null }])
  await page.mouse.click(box.x + 150, lane)
  await press('Backspace')
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'empty')
  await press('ControlOrMeta+z')
  expect(await clips()).toEqual([{ start: 2, offset: 2, length: null }])
})

test('recording again on a track adds to its take', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const track = async () => (await (await request.get(`/api/projects/${projectId}`)).json()).tracks[0]
  const firstId = (await track()).takes[0].id
  const clips = async () => {
    const t = await track()
    return t.takes.find((k) => k.id === t.activeTakeId).clips
  }
  await page.goto(`/#/project/${projectId}`)
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  const canvas = page.locator('.lanes canvas')
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const box = await canvas.boundingBox()
  // Record about 3.5 s from a timeline position (40 px per second).
  const recordAt = async (x) => {
    await page.mouse.click(box.x + x, box.y + 10)
    await page.keyboard.press('r')
    await page.waitForTimeout(3500)
    await page.keyboard.press(' ')
  }

  // After the first recording: added to the same take.
  await recordAt(320)
  await expect.poll(async () => (await clips()).length, { timeout: 15_000 }).toBe(2)
  const [first, later] = await clips()
  expect((await track()).activeTakeId).toBe(firstId)
  expect(first).toEqual({ start: 0, offset: 0, length: null })
  expect(later.start).toBe(8)
  expect(later.take).toBeTruthy()
  await expect(page.getByRole('combobox', { name: 'Take' })).toHaveCount(0)

  // Over part of it: only that stretch is replaced.
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  await recordAt(80)
  await expect.poll(async () => (await clips()).length, { timeout: 15_000 }).toBe(4)
  const [before, middle, after] = await clips()
  expect(before).toEqual({ start: 0, offset: 0, length: 2 })
  expect(middle.start).toBe(2)
  expect(after.start).toBeCloseTo(middle.start + middle.length, 5)
  expect(after.take).toBeUndefined()

  // Undo takes the last recording out again.
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(async () => (await clips()).length).toBe(2)
})

test('Shift+click selects several tracks and pieces to edit them together', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const clipsOf = async () =>
    (await (await request.get(`/api/projects/${projectId}`)).json()).tracks.map((t) => t.takes[0].clips)
  const tracks = async () => (await (await request.get(`/api/projects/${projectId}`)).json()).tracks
  await page.goto(`/#/project/${projectId}`)
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  const canvas = page.locator('.lanes canvas')
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const box = await canvas.boundingBox()
  const lane = (i) => box.y + 28 + 76 * i + 38
  const saved = () => page.waitForResponse((r) => r.request().method() === 'PUT')
  // page.mouse.click ignores modifiers, so hold Shift down around the click.
  const shiftClick = async (x, y) => {
    await page.keyboard.down('Shift')
    await page.mouse.click(x, y)
    await page.keyboard.up('Shift')
  }
  const press = async (key) => {
    const done = saved()
    await page.keyboard.press(key)
    await done
  }

  // Select both tracks, then T splits both at the playhead (2 s = 80 px).
  await page.mouse.click(box.x + 40, lane(0))
  await shiftClick(box.x + 40, lane(1))
  await expect(page.locator('.track.selected')).toHaveCount(2)
  await page.mouse.click(box.x + 80, box.y + 10)
  await press('t')
  expect(await clipsOf()).toEqual([
    [
      { start: 0, offset: 0, length: 2 },
      { start: 2, offset: 2, length: null },
    ],
    [
      { start: 0, offset: 0, length: 2 },
      { start: 2, offset: 2, length: null },
    ],
  ])

  // Select the second piece on both tracks and drag them together: 1.2 s later snaps to the beat at 3 s.
  await page.mouse.click(box.x + 120, lane(0))
  await shiftClick(box.x + 120, lane(1))
  const moved = saved()
  await page.mouse.move(box.x + 120, lane(0))
  await page.mouse.down()
  await page.mouse.move(box.x + 168, lane(0), { steps: 5 })
  await page.mouse.up()
  await moved
  expect((await clipsOf()).map((c) => c[1].start)).toEqual([3, 3])

  // M on one selected track mutes both; Delete removes both selected pieces.
  const firstHead = page.locator('.track').first()
  const muted = saved()
  await firstHead.getByRole('button', { name: 'M' }).click()
  await muted
  expect((await tracks()).map((t) => t.muted)).toEqual([true, true])
  await press('Delete')
  expect(await clipsOf()).toEqual([[{ start: 0, offset: 0, length: 2 }], [{ start: 0, offset: 0, length: 2 }]])

  // A plain click selects just one track again.
  await page.mouse.click(box.x + 40, lane(1))
  await expect(page.locator('.track.selected')).toHaveCount(1)
})

test('the page only draws while something is moving', async ({ page, request }) => {
  await page.addInitScript(() => {
    window.frames_ = 0
    const raf = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = (cb) => {
      window.frames_++
      return raf(cb)
    }
  })
  const projectId = await projectWithTakes(request, 1)
  await page.goto(`/#/project/${projectId}`)
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  await page.waitForTimeout(1000)
  const frames = () => page.evaluate(() => window.frames_)

  const idleStart = await frames()
  await page.waitForTimeout(2000)
  expect((await frames()) - idleStart).toBeLessThan(5)

  await page.keyboard.press(' ')
  const playStart = await frames()
  await page.waitForTimeout(1000)
  expect((await frames()) - playStart).toBeGreaterThan(20)
  await page.keyboard.press(' ')
  await page.waitForTimeout(500)
  const stopped = await frames()
  await page.waitForTimeout(1000)
  expect((await frames()) - stopped).toBeLessThan(5)
})
