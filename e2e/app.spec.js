import { test, expect } from '@playwright/test'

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
  await expect(page.locator('.take-preview video')).toHaveCount(1)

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
