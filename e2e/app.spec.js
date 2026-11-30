import { test, expect } from '@playwright/test'

test('page loads and talks to the server', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('#app')).toContainText('0 project(s)')
})
