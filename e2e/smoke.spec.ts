import { expect, test, type Page } from 'playwright/test';

async function openApp(page: Page): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByText('Live Belgian Trains')).toBeVisible();
  // The overlay only disappears once the MapLibre style has loaded.
  await expect(page.locator('#loading')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.locator('.train').first()).toBeVisible();
  expect(errors).toEqual([]);
}

test('shows the map, attribution and live train list', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same UI; covered by the desktop project');
  await openApp(page);
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  await expect(page.locator('#attribution')).toContainText('Source: SNCB/NMBS - Open Data');
  await expect(page.locator('#count')).toContainText('train');
  await expect(page.locator('.footer .estimate')).toContainText('estimated');
});

test('filters the list, opens detail, follows and switches projection', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same interaction; the mobile project checks the sheet layout');
  await openApp(page);
  const firstRow = page.locator('.train').first();
  const label = (await firstRow.locator('.train-label').innerText()).trim();

  await page.locator('#search').fill(label);
  await expect(page.locator('.train')).toHaveCount(1);
  await expect(page.locator('.train-label')).toHaveText(label);

  await page.locator('.train').first().click();
  await expect(page.locator('#detail')).toBeVisible();
  await expect(page.locator('#detail-label')).toHaveText(label);
  await expect(page.locator('.stop').first()).toBeVisible();
  expect(await page.locator('.stop').count()).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#detail-note')).toContainText('estimated');

  await page.locator('#follow').click();
  await expect(page.locator('#follow')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#close-detail').click();
  await expect(page.locator('#detail')).toBeHidden();

  await expect(page.locator('#projection')).toHaveText('Mercator view');
  await page.locator('#projection').click();
  await expect(page.locator('#projection')).toHaveText('Globe view');
});

test('mobile layout keeps the attribution readable above the sheets', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'mobile-only layout');
  await openApp(page);
  await expect(page.locator('.footer .estimate')).toBeVisible();
  await page.locator('.train').first().click();
  const footer = page.locator('.footer');
  await expect(footer).toBeVisible();
  await expect(page.locator('#attribution')).toBeVisible();

  const footerBox = await footer.boundingBox();
  const panelBox = await page.locator('#panel').boundingBox();
  expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  // The bottom sheet sits above the attribution strip, not on top of it.
  expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(footerBox!.y + 1);
});
