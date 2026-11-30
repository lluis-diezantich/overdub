import { test, expect } from '@playwright/test'
import { projectWithTakes } from './fixtures.mjs'

test('record a take and see it converted', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'recording is only offered in Chrome')
  page.on('pageerror', (e) => console.log('page error:', e.message))
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await expect(page).toHaveURL(/#\/project\//)

  const record = page.getByRole('button', { name: 'Record' })
  await expect(record).toBeEnabled()
  await page.keyboard.press('r')
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()
  // Count-in at 100 BPM is 2.4 s; record about 2 s after it.
  await page.waitForTimeout(4500)
  await page.keyboard.press(' ')

  const status = page.locator('.track .take-status')
  await expect(status).toHaveText(/^0:0\d/, { timeout: 30_000 })
  await expect(page.locator('.grid .tile')).toHaveCount(1)

  await page.reload()
  await expect(page.locator('.track .take-status')).toHaveText(/^0:0\d/)
})

test('projects can be renamed and deleted', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await page.getByLabel('Name').fill('Bass line')
  await page.getByLabel('Name').press('Tab')
  await page.getByRole('link', { name: '← Projects' }).click()
  await expect(page.getByRole('link', { name: 'Bass line' })).toBeVisible()
  page.once('dialog', (d) => d.accept())
  await page.locator('li', { hasText: 'Bass line' }).getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByRole('link', { name: 'Bass line' })).toHaveCount(0)
})

test('Firefox explains that recording needs Chrome', async ({ page, browserName }) => {
  test.skip(browserName !== 'firefox')
  await page.goto('/')
  await page.getByRole('button', { name: 'New project' }).click()
  await expect(page.getByText('Recording is only accurate in Chrome')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Record' })).toBeDisabled()
  await page.goto('/#/calibrate')
  await expect(page.getByRole('button', { name: 'Start' })).toBeDisabled()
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
    els.map((el) => Math.abs(el.querySelector('video').currentTime - Number(el.dataset.expected))),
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

test('recording a new track plays the earlier one alongside', async ({ page, request, browserName }) => {
  test.skip(browserName !== 'chromium', 'recording is only offered in Chrome')
  const projectId = await projectWithTakes(request, 1)
  await page.goto(`/#/project/${projectId}`)
  await page.getByRole('button', { name: '+ Add track' }).click()
  await expect(page.locator('.track.selected .take-status')).toHaveText('Empty')
  await expect(page.getByRole('button', { name: 'Record' })).toBeEnabled()

  await page.keyboard.press('r')
  // After the 2.4 s count-in, the first take plays while recording.
  await page.waitForTimeout(3500)
  const playing = await page.locator('.grid .tile video').evaluate((v) => !v.paused && v.currentTime > 0.3)
  expect(playing).toBe(true)
  await page.keyboard.press(' ')

  await expect(page.locator('.grid .tile')).toHaveCount(2, { timeout: 30_000 })
  await expect(page.locator('.clock')).toHaveText('0:00')
})
