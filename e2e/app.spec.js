import { readdirSync, statSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { backingTrack, projectWithTakes, record } from './fixtures.mjs'
import { drag, openTimeline, plain, saving, server, shiftClick } from './helpers.mjs'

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

test('an empty project is not kept', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await page.getByLabel('Project name').fill('Bass line')
  await saving(page, () => page.getByLabel('Project name').press('Enter'))
  // A reload opens it again, so it stays.
  await page.reload()
  await expect(page.getByLabel('Project name')).toHaveValue('Bass line')
  // Leaving it with nothing recorded discards it.
  await page.getByRole('link', { name: '← Projects' }).click()
  await expect(page.locator('section.projects')).toBeVisible()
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
  const clip = async () => (await server(request, projectId).clips())?.[0]
  const { x, lane, ruler } = await openTimeline(page, projectId)

  // At 100 BPM a beat is 0.6 s. Moving by 2 s snaps to 1.8 s.
  await saving(page, () => drag(page, x(3), x(5), lane()))
  expect(await clip()).toMatchObject({ start: 1.8, offset: 0, length: null })

  // The end is at 7.8 s. Pulling it back 1 s snaps the end to 6.6 s.
  await saving(page, () => drag(page, x(7.78), x(6.78), lane()))
  expect(await clip()).toMatchObject({ start: 1.8, length: 4.8 })

  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  expect(await clip()).toMatchObject({ start: 1.8, length: null })
  await saving(page, () => page.keyboard.press('ControlOrMeta+Shift+z'))
  expect(await clip()).toMatchObject({ length: 4.8 })
  // The page shows the redone (trimmed, 4.8 s) take.
  await expect(page.locator('.track')).toHaveAttribute('title', /^0:05/)

  await page.mouse.click(x(3.75), lane())
  await saving(page, () => page.keyboard.press('Delete'))
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'empty')
  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  await expect(page.locator('.track')).toHaveAttribute('title', /^0:05/)

  // Clicking the ruler moves the playhead.
  await page.mouse.click(x(5), ruler)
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
  const clips = () => server(request, projectId).clips()
  const { canvas, x, lane, ruler } = await openTimeline(page, projectId)
  const menu = async (at, item) => {
    await page.mouse.click(x(at), lane(), { button: 'right' })
    await saving(page, () => page.getByRole('menuitem', { name: item }).click())
  }

  // Right-clicking at 2.5 s splits on the beat at 2.4 s.
  await menu(2.5, 'Split here')
  expect(await clips()).toEqual([
    { start: 0, offset: 0, length: 2.4 },
    { start: 2.4, offset: 2.4, length: null },
  ])
  await menu(5, 'Delete this piece')
  expect(await clips()).toEqual([{ start: 0, offset: 0, length: 2.4 }])
  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  expect(await clips()).toHaveLength(2)
  await menu(1, 'Join with next piece')
  expect(await clips()).toEqual([{ start: 0, offset: 0, length: null }])

  // Dragging on the ruler from 1 s to 3 s makes a loop from 1.2 s to 3 s; playback stays inside it.
  await drag(page, x(1), x(3), ruler)
  await expect(canvas).toHaveAttribute('data-loop', 'on')
  await page.keyboard.press(' ')
  await page.waitForTimeout(3500)
  expect(['0:01', '0:02', '0:03']).toContain(await page.locator('.clock').textContent())
  await page.keyboard.press(' ')

  // One click on the loop turns it off and on; a double-click removes it.
  await page.mouse.click(x(2.1), ruler)
  await expect(canvas).toHaveAttribute('data-loop', 'off')
  await page.mouse.click(x(2.1), ruler)
  await expect(canvas).toHaveAttribute('data-loop', 'on')
  await page.mouse.dblclick(x(2.1), ruler)
  await expect(canvas).toHaveAttribute('data-loop', 'none')
})

test('T splits at the playhead and Delete removes the clicked piece', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const clips = () => server(request, projectId).clips()
  const { x, lane, ruler } = await openTimeline(page, projectId)

  // Move the playhead to 2 s, then split there: no snapping, it's exactly where the playhead is.
  await page.mouse.click(x(2), ruler)
  await saving(page, () => page.keyboard.press('t'))
  expect(await clips()).toEqual([
    { start: 0, offset: 0, length: 2 },
    { start: 2, offset: 2, length: null },
  ])

  await page.mouse.click(x(1), lane())
  await saving(page, () => page.keyboard.press('Delete'))
  expect(await clips()).toEqual([{ start: 2, offset: 2, length: null }])
  await page.mouse.click(x(3.75), lane())
  await saving(page, () => page.keyboard.press('Backspace'))
  await expect(page.locator('.track')).toHaveAttribute('data-state', 'empty')
  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  expect(await clips()).toEqual([{ start: 2, offset: 2, length: null }])
})

test('recording again on a track adds to its take', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const { tracks, clips } = server(request, projectId)
  const firstId = (await tracks())[0].takes[0].id
  const { x, ruler } = await openTimeline(page, projectId)
  // Record about 3.5 s from a timeline position, and wait until the take is on the timeline.
  const recordAt = async (seconds) => {
    await page.mouse.click(x(seconds), ruler)
    await page.keyboard.press('r')
    await page.waitForTimeout(3500)
    const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
    await page.keyboard.press(' ')
    await finished
    await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  }

  // After the first recording: added to the same take.
  await recordAt(8)
  const [first, later] = await clips()
  expect((await tracks())[0].activeTakeId).toBe(firstId)
  expect(first).toEqual({ start: 0, offset: 0, length: null })
  expect(later.start).toBe(8)
  expect(later.take).toBeTruthy()

  // Over part of it: only that stretch is replaced.
  await recordAt(2)
  const [before, middle, after, end] = await clips()
  expect(before).toEqual({ start: 0, offset: 0, length: 2 })
  expect(middle.start).toBe(2)
  expect(after.start).toBeCloseTo(middle.start + middle.length, 5)
  expect(after.take).toBeUndefined()
  expect(end.start).toBe(8)

  // Undo takes the last recording out again.
  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  expect(await clips()).toHaveLength(2)
})

test('Shift+click selects several tracks and pieces to edit them together', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const { tracks } = server(request, projectId)
  const clipsOf = async () => (await tracks()).map((t) => plain(t.takes[0].clips))
  const { x, lane, ruler } = await openTimeline(page, projectId)

  // Select both tracks, then T splits both at the playhead (2 s).
  await page.mouse.click(x(1), lane(0))
  await shiftClick(page, x(1), lane(1))
  await expect(page.locator('.track.selected')).toHaveCount(2)
  await page.mouse.click(x(2), ruler)
  await saving(page, () => page.keyboard.press('t'))
  const split = [
    { start: 0, offset: 0, length: 2 },
    { start: 2, offset: 2, length: null },
  ]
  expect(await clipsOf()).toEqual([split, split])

  // Select the second piece on both tracks and drag them together: 1.2 s later snaps to the beat at 3 s.
  await page.mouse.click(x(3), lane(0))
  await shiftClick(page, x(3), lane(1))
  await saving(page, () => drag(page, x(3), x(4.2), lane(0)))
  expect((await clipsOf()).map((c) => c[1].start)).toEqual([3, 3])

  // M on one selected track mutes both; Delete removes both selected pieces.
  await saving(page, () => page.locator('.track').first().getByRole('button', { name: 'M' }).click())
  expect((await tracks()).map((t) => t.muted)).toEqual([true, true])
  await saving(page, () => page.keyboard.press('Delete'))
  expect(await clipsOf()).toEqual([[{ start: 0, offset: 0, length: 2 }], [{ start: 0, offset: 0, length: 2 }]])

  // A plain click selects just one track again.
  await page.mouse.click(x(1), lane(1))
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

test('a tile only keeps the videos it shows or is about to show', async ({ page, request }) => {
  // One track made of three recordings: 0–6 s, then 8–14 s and 16–22 s added later.
  const projectId = await projectWithTakes(request, 1)
  const [track] = await server(request, projectId).tracks()
  await record(request, projectId, track.id, 8)
  await record(request, projectId, track.id, 16)
  const { x, ruler } = await openTimeline(page, projectId)
  const videos = page.locator('.grid .tile video')
  const loaded = () => page.locator('.grid .tile video[src]').count()
  await expect(videos).toHaveCount(3)
  expect(await loaded()).toBe(1)

  // Playing from 5 s: the next recording (due at 8 s) is loaded ahead, the last one isn't.
  await page.mouse.click(x(5), ruler)
  await page.keyboard.press(' ')
  await page.waitForTimeout(500)
  expect(await loaded()).toBe(2)
  await page.waitForTimeout(3500)
  // Now inside the second recording, which is shown; the first one has been let go.
  await expect(page.locator('.grid .tile')).not.toHaveClass(/idle/)
  expect(await loaded()).toBeLessThanOrEqual(2)
  await page.keyboard.press(' ')
})

test('recording shows nothing through the pre-roll without a count-in, then REC', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const { clips } = server(request, projectId)
  const { x, ruler } = await openTimeline(page, projectId)
  const badge = page.locator('.rec-badge')
  await expect(badge).toBeHidden()

  // From 4 s with the default one-bar pre-roll (2.4 s at 100 BPM): playback starts at 1.6 s, and
  // recording at 4 s; with the count-in off there's no count before it.
  await page.mouse.click(x(4), ruler)
  await page.keyboard.press('r')
  await page.waitForTimeout(800)
  await expect(badge).toBeHidden()
  await expect(badge).toHaveText(/^● REC 0:0\d$/, { timeout: 5000 })
  await page.waitForTimeout(1500)
  const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
  await page.keyboard.press(' ')
  await finished
  await expect(badge).toBeHidden()

  // The new piece starts at the playhead, not where the pre-roll began.
  const [before, recorded] = await clips()
  expect(before).toEqual({ start: 0, offset: 0, length: 4 })
  expect(recorded.start).toBe(4)
})

test('pre-roll can be changed in Settings', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  await page.goto(`/#/project/${projectId}`)
  await page.getByLabel('Settings').click()
  await saving(page, () => page.getByLabel('Pre-roll before recording').selectOption('2'))
  expect((await server(request, projectId).project()).preRollBars).toBe(2)
})

test('monitor can be turned on', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  await page.goto(`/#/project/${projectId}`)
  await saving(page, () => page.getByLabel('Monitor off').click())
  expect((await server(request, projectId).project()).monitor.enabled).toBe(true)
  await expect(page.getByLabel(/^Monitor on/)).toHaveAttribute('aria-pressed', 'true')
})

test('dragging a tile onto another swaps their places in the grid', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const slots = async () => (await server(request, projectId).tracks()).map((t) => t.gridSlot)
  await page.goto(`/#/project/${projectId}`)
  const labels = page.locator('.grid .tile .label')
  await expect(labels).toHaveText(['Part 1', 'Part 2'])
  const tiles = page.locator('.grid .tile')
  await saving(page, () => tiles.nth(1).dragTo(tiles.nth(0)))
  expect(await slots()).toEqual([1, 0])
  await expect(labels).toHaveText(['Part 2', 'Part 1'])
  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  await expect(labels).toHaveText(['Part 1', 'Part 2'])
})

test('recording round a loop makes a take each time round, picked in the track head', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const { x, ruler } = await openTimeline(page, projectId)
  const badge = page.locator('.rec-badge')

  // A loop from 1.2 s to 3 s (1.8 s), gone round at least twice.
  await drag(page, x(1), x(3), ruler)
  await page.keyboard.press('r')
  await expect(badge).toHaveText(/round 1$/, { timeout: 5000 })
  await expect(badge).toHaveText(/round 3$/, { timeout: 5000 })
  const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
  await page.keyboard.press(' ')
  await finished

  // The take from before, then one for each whole time round; the last one plays.
  const counter = page.locator('.versions .count')
  await expect(counter).toHaveText('Take 3/3')
  const active = async () => (await server(request, projectId).tracks())[0].activeTakeId
  const last = await active()
  await saving(page, () => page.getByTitle('Previous take').click())
  await expect(counter).toHaveText('Take 2/3')
  expect(await active()).not.toBe(last)

  await saving(page, () => page.getByTitle('Delete this take').click())
  await expect(counter).toHaveText('Take 2/2')
})

test('changing take while the loop plays is heard at once', async ({ page, request }) => {
  // Note where in its recording each sound starts playing.
  await page.addInitScript(() => {
    window.starts = []
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (when, offset, length) {
      window.starts.push(offset)
      return start.call(this, when, offset, length)
    }
  })
  const projectId = await projectWithTakes(request, 1)
  const { x, ruler } = await openTimeline(page, projectId)
  await drag(page, x(1), x(3), ruler)
  await page.keyboard.press('r')
  await expect(page.locator('.rec-badge')).toHaveText(/round 3$/, { timeout: 8000 })
  const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
  await page.keyboard.press(' ')
  await finished
  await expect(page.locator('.versions .count')).toHaveText('Take 3/3')
  await page.waitForTimeout(1000)

  // Take 3 is the second time round, 3–4.8 s into the recording; take 2 the first, 1.2–3 s.
  await page.keyboard.press(' ')
  await page.waitForTimeout(500)
  await page.evaluate(() => (window.starts = []))
  await saving(page, () => page.getByTitle('Previous take').click())
  await page.waitForTimeout(300)
  const starts = await page.evaluate(() => window.starts)
  expect(starts.some((t) => t >= 1.2 && t < 3)).toBe(true)
  await page.keyboard.press(' ')
})

test('a deleted track is no longer selected, and Enter presses a focused button', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await openTimeline(page, projectId)
  const heads = page.locator('.heads .track')
  page.on('dialog', (d) => d.accept())
  await heads.first().click()
  await saving(page, () => heads.first().getByTitle('Delete track').click())
  await expect(heads).toHaveCount(1)
  await expect(page.locator('.heads .track.selected')).toHaveCount(0)
  await page.keyboard.press('t')
  expect(errors).toEqual([])

  // Mute, focused with Tab, toggled by Enter.
  const mute = heads.first().getByTitle('Mute')
  await mute.focus()
  await saving(page, () => page.keyboard.press('Enter'))
  await expect(mute).toHaveAttribute('aria-pressed', 'true')
})

test('with the count-in on, the camera counts the beats until recording starts', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  const { x, ruler } = await openTimeline(page, projectId)
  await saving(page, () => page.getByLabel('Count-in off').click())
  const badge = page.locator('.rec-badge')
  await page.mouse.click(x(4), ruler)
  await page.keyboard.press('r')
  // A bar of count-in and a bar of pre-roll: eight beats.
  await expect(badge).toHaveText(/^[1-8]$/)
  await expect(badge).toHaveText(/^● REC/, { timeout: 8000 })
  const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
  await page.keyboard.press(' ')
  await finished
})

test('shortcuts: ? lists them, Z fits the project, ⌘A selects everything', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  await openTimeline(page, projectId)
  await page.keyboard.press('?')
  const dialog = page.locator('dialog.shortcuts')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Zoom to fit')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByLabel('Shortcuts').click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('?')
  await expect(dialog).toBeHidden()

  await page.keyboard.press('ControlOrMeta+a')
  await expect(page.locator('.heads .track.selected')).toHaveCount(2)
  await page.keyboard.press('z')
})

test('deleting a track asks first, unless turned off in Settings', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  await openTimeline(page, projectId)
  const heads = page.locator('.heads .track')
  page.once('dialog', (d) => d.dismiss())
  await heads.first().getByTitle('Delete track').click()
  await expect(heads).toHaveCount(2)

  await page.getByLabel('Settings').click()
  await saving(page, () => page.getByLabel('Ask before deleting a track').uncheck())
  await saving(page, () => heads.first().getByTitle('Delete track').click())
  await expect(heads).toHaveCount(1)
})

test('a piece dragged down moves to the track below', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const { clips } = server(request, projectId)
  const { x, lane } = await openTimeline(page, projectId)
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT')
  await page.mouse.move(x(2), lane(0))
  await page.mouse.down()
  await page.mouse.move(x(2), lane(1), { steps: 5 })
  await page.mouse.up()
  await saved
  expect(await clips(0)).toBeUndefined()
  const moved = await clips(1)
  expect(moved).toHaveLength(2)
  expect(moved.map((c) => c.start)).toEqual([0, 0])
  // It plays its recording from a copy made for the second track.
  expect(moved.filter((c) => c.take)).toHaveLength(1)
})

test('copy, paste and duplicate pieces', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const { clips } = server(request, projectId)
  const { x, lane, ruler } = await openTimeline(page, projectId)

  // Copy the first track's piece and paste it at 8 s on the second track.
  await page.mouse.click(x(2), lane(0))
  await page.keyboard.press('ControlOrMeta+c')
  await page
    .locator('.heads .track')
    .nth(1)
    .click({ position: { x: 4, y: 4 } })
  await page.mouse.click(x(8), ruler)
  await saving(page, () => page.keyboard.press('ControlOrMeta+v'))
  expect((await clips(1)).map((c) => c.start)).toEqual([0, 8])
  expect(await clips(0)).toEqual([{ start: 0, offset: 0, length: null }])

  // Duplicate the first track's piece: right after it, at 6 s.
  await page.mouse.click(x(2), lane(0))
  await saving(page, () => page.keyboard.press('ControlOrMeta+d'))
  const first = await clips(0)
  expect(first.map((c) => c.start)).toEqual([0, 6])
  expect(first[1].offset).toBe(0)
})

test('the start page shows each project as a card: rename, duplicate, delete', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  await page.goto('/')
  const card = page.locator(`.card[data-project="${projectId}"]`)
  await expect(card).toContainText('2 tracks · 100 BPM 4/4')
  await expect(card).toContainText('edited just now')
  // The fixture's takes have video, so the card shows a picture of the grid.
  await expect(card.locator('img')).toHaveJSProperty('complete', true)
  expect(await card.locator('img').evaluate((img) => img.naturalWidth)).toBe(480)

  await card.getByRole('button', { name: /^More for/ }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await card.getByLabel('Project name').fill('Song')
  await card.getByLabel('Project name').press('Enter')
  await expect(page.locator(`.card[data-project="${projectId}"] .card-name`)).toHaveText('Song')

  await page
    .locator(`.card[data-project="${projectId}"]`)
    .getByRole('button', { name: /^More for/ })
    .click()
  await page.getByRole('menuitem', { name: 'Duplicate' }).click()
  await expect(page.locator('.card', { hasText: 'Song copy' })).toHaveCount(1)

  page.once('dialog', (d) => d.accept())
  await page
    .locator('.card', { hasText: 'Song copy' })
    .getByRole('button', { name: /^More for/ })
    .click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(page.locator('.card', { hasText: 'Song copy' })).toHaveCount(0)
})

test('device notes sit behind a small icon on the camera', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  await openTimeline(page, projectId)
  const icon = page.locator('.device-status button')
  await expect(icon).toBeVisible()
  const notes = page.locator('.device-status .devices')
  await expect(notes).toBeHidden()
  await icon.hover()
  await expect(notes).toBeVisible()
  await expect(notes).toContainText('Not calibrated')
  // The details stay open while moving onto them, so the link can be clicked.
  await notes.getByRole('link', { name: 'Calibrate' }).click()
  await expect(page).toHaveURL(/#\/calibrate/)
})

test('undo still works after a reload', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  await openTimeline(page, projectId)
  const name = page.getByLabel('Track name')
  await name.fill('Bass')
  await saving(page, () => name.press('Enter'))
  await page.locator('.timeline').click({ position: { x: 5, y: 5 } })
  await page.reload()
  await expect(page.getByLabel('Track name')).toHaveValue('Bass')
  await page.locator('.lanes canvas').click({ position: { x: 600, y: 10 } })
  await saving(page, () => page.keyboard.press('ControlOrMeta+z'))
  await expect(page.getByLabel('Track name')).toHaveValue('Part 1')
})

test('the click plays during playback, after a count-in when it is on', async ({ page, request }) => {
  // Count the clicks the page schedules.
  await page.addInitScript(() => {
    window.clicks = 0
    const start = OscillatorNode.prototype.start
    OscillatorNode.prototype.start = function (...args) {
      window.clicks++
      return start.apply(this, args)
    }
  })
  const projectId = await projectWithTakes(request, 1)
  await openTimeline(page, projectId)
  await saving(page, () => page.getByLabel('Count-in off').click())
  await page.keyboard.press(' ')
  // A bar of count-in at 100 BPM is 2.4 s: the playhead waits at the start meanwhile.
  await page.waitForTimeout(1200)
  await expect(page.locator('.clock')).toHaveText('0:00')
  expect(await page.evaluate(() => window.clicks)).toBeGreaterThan(1)
  await page.waitForTimeout(2500)
  await expect(page.locator('.clock')).not.toHaveText('0:00')
  const during = await page.evaluate(() => window.clicks)
  await page.waitForTimeout(1000)
  // Clicks go on while playing, as the click is on.
  expect(await page.evaluate(() => window.clicks)).toBeGreaterThan(during)
  await page.keyboard.press(' ')
})

test('export only the loop, and cancel an export', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 2)
  const { x, ruler } = await openTimeline(page, projectId)
  await page.getByLabel('Export', { exact: true }).click()
  await expect(page.getByText(/Loop only/)).toBeHidden()
  await page.getByLabel('Export', { exact: true }).click()

  await drag(page, x(1), x(3), ruler)
  await page.getByLabel('Export', { exact: true }).click()
  await page.getByText(/Loop only/).click()
  await page.getByRole('button', { name: 'Export audio' }).click()
  await expect(page.locator('.export-status')).toContainText('Done', { timeout: 20000 })

  await page.getByRole('button', { name: 'Export video' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.locator('.export-status')).toHaveText('Export cancelled.', { timeout: 20000 })
})

test('a take that could not be used is shown on its track and said at once', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 1)
  await openTimeline(page, projectId)
  await page
    .locator('.track-sleeve input[type=file]')
    .setInputFiles({ name: 'Broken.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not really audio') })
  await expect(page.locator('.toast.error')).toContainText('"Broken": the take could not be used', { timeout: 20000 })
  await expect(page.locator('.heads .track').last().locator('.track-alert.error')).toBeVisible()
})

test('a track is moved by dragging its dot', async ({ page, request }) => {
  const projectId = await projectWithTakes(request, 3)
  await openTimeline(page, projectId)
  const dot = page.locator('.heads .track').first().locator('.track-dot')
  const last = await page.locator('.heads .track').nth(2).boundingBox()
  const box = await dot.boundingBox()
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT')
  await page.mouse.move(box.x + 6, box.y + 6)
  await page.mouse.down()
  await page.mouse.move(box.x + 6, last.y + last.height - 5, { steps: 6 })
  await page.mouse.up()
  await saved
  const names = (await server(request, projectId).tracks()).map((t) => t.name)
  expect(names).toEqual(['Part 2', 'Part 3', 'Part 1'])
  await expect(page.locator('.heads .track-name').first()).toHaveValue('Part 2')
})

test('a project whose only track was deleted is not kept', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await page.getByLabel('Project name').fill('Gone soon')
  await saving(page, () => page.getByLabel('Project name').press('Enter'))
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  await page.keyboard.press('r')
  await page.waitForTimeout(1500)
  const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
  await page.keyboard.press(' ')
  await finished
  page.on('dialog', (d) => d.accept())
  await saving(page, () => page.getByTitle('Delete track').click())
  await page.getByRole('link', { name: '← Projects' }).click()
  await expect(page.locator('section.projects')).toBeVisible()
  await expect(page.getByText('Gone soon')).toHaveCount(0)
})

test('the input and output are chosen in Settings, and recordings name them for calibration', async ({
  page,
  request,
}) => {
  const projectId = await projectWithTakes(request, 1)
  await openTimeline(page, projectId)
  await page.getByLabel('Settings').click()
  const input = page.getByLabel('Input', { exact: true })
  await expect(input.locator('option')).not.toHaveCount(1)
  const options = await input.locator('option').allTextContents()
  // Choosing another microphone opens it instead.
  const other = options.find((o) => o.startsWith('Fake Audio Input'))
  await input.selectOption({ label: other })
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  const started = page.waitForRequest((r) => r.url().endsWith('/takes') && r.method() === 'POST')
  await page.getByLabel('Settings').click()
  await page.locator('.lanes canvas').click({ position: { x: 600, y: 10 } })
  await page.keyboard.press('r')
  const body = (await started).postDataJSON()
  expect(body.devices).toMatch(new RegExp(`^${other} \\| `))
  await page.waitForTimeout(800)
  const finished = page.waitForResponse((r) => r.url().endsWith('/finish'))
  await page.keyboard.press(' ')
  await finished
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('takestack.devices')).input)).not.toBe('')
})

test('calibration offers the same device menus', async ({ page }) => {
  await page.goto('/#/calibrate')
  await expect(page.getByLabel('Input', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Output', { exact: true })).toBeVisible()
})
