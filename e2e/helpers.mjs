import { expect } from '@playwright/test'

// Ruler and lane sizes from web/js/timeline-view.js; the timeline starts at 40 px per second.
export const RULER = 28
export const ROW = 76
export const PX_PER_SECOND = 40

export const plain = (clips) => clips?.map(({ id: _, ...c }) => c)

// The project as the server has it now.
export function server(request, projectId) {
  const project = async () => (await request.get(`/api/projects/${projectId}`)).json()
  const tracks = async () => (await project()).tracks
  // The pieces of a track's active take, without their ids, to compare positions.
  const clips = async (i = 0) => {
    const track = (await tracks())[i]
    return plain(track.takes.find((k) => k.id === track.activeTakeId)?.clips)
  }
  return { project, tracks, clips }
}

// Open a project and get the timeline ready to click on: the device warnings (which push it down) have
// appeared and it's in the middle of the screen.
export async function openTimeline(page, projectId) {
  await page.goto(`/#/project/${projectId}`)
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()
  const canvas = page.locator('.lanes canvas')
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const box = await canvas.boundingBox()
  return {
    canvas,
    box,
    // The middle of track lane `i`, and a point on the ruler.
    lane: (i = 0) => box.y + RULER + ROW * i + ROW / 2,
    ruler: box.y + 10,
    x: (seconds) => box.x + seconds * PX_PER_SECOND,
  }
}

// Do something that saves the project and wait until the page has the saved project back, so the next
// step sees it.
export async function saving(page, action) {
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT')
  await action()
  await saved
}

// page.mouse.click ignores modifiers, so hold Shift down around the click.
export async function shiftClick(page, x, y) {
  await page.keyboard.down('Shift')
  await page.mouse.click(x, y)
  await page.keyboard.up('Shift')
}

export async function drag(page, from, to, y) {
  await page.mouse.move(from, y)
  await page.mouse.down()
  await page.mouse.move(to, y, { steps: 5 })
  await page.mouse.up()
}
