import { expect, test, type Page } from 'playwright/test';
import type { Map as MapLibreMap } from 'maplibre-gl';

async function openApp(page: Page): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  // The overlay only disappears once the MapLibre style has loaded.
  await expect(page.locator('#loading')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.locator('#count')).toContainText('train', { timeout: 30_000 });
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  expect(errors).toEqual([]);
}

async function openFilters(page: Page): Promise<void> {
  const panel = page.locator('#filter-panel');
  if (await panel.isHidden()) {
    await page.locator('#count-toggle').click();
  }
  await expect(panel).toBeVisible();
}

const mapZoom = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __map: MapLibreMap }).__map.getZoom());

async function jumpTo(page: Page, center: [number, number], zoom: number): Promise<void> {
  await page.evaluate(
    async ({ center, zoom }) => {
      const map = (window as unknown as { __map: MapLibreMap }).__map;
      map.jumpTo({ center, zoom });
      await new Promise<void>((resolve) => {
        map.once('idle', () => resolve());
        window.setTimeout(resolve, 3000);
      });
    },
    { center, zoom },
  );
}

test('shows the Benelux map, attribution and live count', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same UI; covered by the desktop project');
  await openApp(page);
  await expect(page.locator('.maplibregl-ctrl-attrib-inner')).toContainText('Source: NMBS/SNCB open data · iRail API');
  await expect(page.locator('#count')).toContainText('train');
  await expect(page.locator('.footer-status')).toBeVisible();

  await page.locator('#tools-toggle').click();
  await expect(page.locator('#zoom-in')).toBeHidden();
  await page.reload();
  await expect(page.locator('#zoom-in')).toBeHidden(); // remembered
  await page.locator('#tools-toggle').click();
  await expect(page.locator('#zoom-in')).toBeVisible();
});

test('filters the list, opens detail, follows and switches 2D/3D and dark mode', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same interaction; the mobile project checks the sheet layout');
  await openApp(page);
  await openFilters(page);

  // A running train: a cancelled one has no position for the shared link to fly to.
  const label = await page.evaluate(() =>
    (window as unknown as { __live: { list(): Array<{ label: string; cancelled: boolean }> } }).__live
      .list()
      .find((train) => !train.cancelled)!.label,
  );

  await page.locator('#search').fill(label);
  const option = page.locator('#search-suggestions [data-train]').first();
  await expect(option.locator('.suggestion-badge')).toHaveText(label);

  await option.click();
  await expect(page.locator('#detail')).toBeVisible();
  await expect(page.locator('#detail-badge')).toHaveText(label.split(/\s+/)[0]!);
  await expect(page.locator('#detail-number')).toHaveText(label.split(/\s+/).slice(1).join(' '));
  await expect(page.locator('#detail-headsign')).not.toBeEmpty();
  await expect(page.locator('.stop').first()).toBeVisible();
  expect(await page.locator('.stop').count()).toBeGreaterThanOrEqual(2);

  // The selection is in the URL, so the link can be shared.
  await expect(page).toHaveURL(/[?&]train=/);
  await page.reload();
  await expect(page.locator('#detail')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#detail-number')).toHaveText(label.split(/\s+/).slice(1).join(' '));
  await expect.poll(() => mapZoom(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(14.9);

  // Cab view: the dashboard shows this train, Esc returns to the map with the card still open.
  await page.locator('#cab-button').click();
  await expect(page.locator('.cab')).toBeVisible();
  await expect(page.locator('.cab [data-el="number"]')).toHaveText(label.split(/\s+/).slice(1).join(' '));
  await page.keyboard.press('Escape');
  await expect(page.locator('.cab')).toBeHidden();
  await expect(page.locator('#detail')).toBeVisible();

  // Ride along: the panel shows this train and, once its track loads, the ride progress.
  await page.locator('#ride-button').click();
  await expect(page.locator('.ride-panel')).toBeVisible();
  await expect(page.locator('.ride [data-el="number"]')).toHaveText(label.split(/\s+/).slice(1).join(' '));
  await expect(page.locator('.ride [data-el="progress"]')).toContainText('km');
  await page.keyboard.press('Escape');
  await expect(page.locator('.ride-panel')).toBeHidden();
  await expect(page.locator('#detail')).toBeVisible();

  await page.locator('#follow').click();
  await expect(page.locator('#follow')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#close-detail').click();
  await expect(page.locator('#detail')).toBeHidden();
  await expect(page).not.toHaveURL(/[?&]train=/);

  // Flat by default, with a 3D/2D toggle instead of an always-3D camera.
  await expect(page.locator('#dimension')).toHaveText('3D');
  await page.locator('#dimension').click();
  await expect(page.locator('#dimension')).toHaveText('2D');
  await page.locator('#dimension').click();
  await expect(page.locator('#dimension')).toHaveText('3D');

  await expect(page.locator('body')).not.toHaveClass(/dark/);
  await page.locator('#dark-mode').click();
  await expect(page.locator('body')).toHaveClass(/dark/);
  await expect(page.locator('#dark-mode')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#dark-mode').click();
  await expect(page.locator('body')).not.toHaveClass(/dark/);

  await page.locator('#layers').click();
  await expect(page.locator('#layers-menu')).toBeVisible();
  await page.locator('#layers-menu input[data-layer="stations"]').uncheck();
  await page.locator('#layers-menu input[data-layer="stations"]').check();

  // The old header/Europe controls are gone.
  await expect(page.locator('#europe-view')).toHaveCount(0);
  await expect(page.locator('#reset-view')).toHaveCount(0);
  await expect(page.locator('#projection')).toHaveCount(0);
  await expect(page.locator('.maplibregl-ctrl-attrib-inner')).toContainText('Source: NMBS/SNCB open data · iRail API');
});

test('a station board is shareable through the URL', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same URL handling; covered by the desktop project');
  await openApp(page);
  await openFilters(page);
  await page.locator('#search').fill('Brussel');
  await page.locator('#search-suggestions [role="option"]').first().click();
  await expect(page.locator('#station-board')).toBeVisible();
  await expect(page).toHaveURL(/[?&]station=/);
  await page.reload();
  await expect(page.locator('#station-board')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => mapZoom(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(14.9);
  await page.locator('#station-board button[aria-label="Close departures"]').click();
  await expect(page).not.toHaveURL(/[?&]station=/);
});

test('clicking a train marker on the map opens its detail', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same picking; the desktop project checks the map click');
  await openApp(page);

  // A dot is easiest to hit: full opacity below zoom 9.5.
  const target = await page.evaluate(() => {
    const live = (
      window as unknown as {
        __live?: {
          list(): Array<{ id: string; label: string; cancelled: boolean }>;
          latest: Map<string, { lon: number; lat: number }>;
        };
      }
    ).__live;
    const train = live?.list().find((candidate) => !candidate.cancelled && live.latest.has(candidate.id));
    const position = train ? live?.latest.get(train.id) : null;
    return train && position ? { id: train.id, label: train.label, lon: position.lon, lat: position.lat } : null;
  });
  expect(target).not.toBeNull();

  await jumpTo(page, [target!.lon, target!.lat], 8.5);
  await page.waitForTimeout(400);

  const point = await page.evaluate((id) => {
    const map = (window as unknown as { __map: MapLibreMap }).__map;
    const live = (
      window as unknown as {
        __live?: { latest: Map<string, { lon: number; lat: number }> };
      }
    ).__live;
    const position = live?.latest.get(id);
    return position ? map.project([position.lon, position.lat]) : null;
  }, target!.id);
  expect(point).not.toBeNull();

  await page.mouse.click(point!.x, point!.y);
  await expect(page.locator('#detail')).toBeVisible();
  await expect(page.locator('#detail-badge')).toHaveText(target!.label.split(/\s+/)[0]!);
  await expect(page.locator('#detail-number')).toHaveText(target!.label.split(/\s+/).slice(1).join(' '));

  // Clicking empty map still clears the selection.
  const empty = await page.evaluate(() => {
    const map = (window as unknown as { __map: MapLibreMap }).__map;
    const live = (
      window as unknown as {
        __live?: { latest: Map<string, { lon: number; lat: number }> };
      }
    ).__live;
    const trains = [...(live?.latest.values() ?? [])].map((position) =>
      map.project([position.lon, position.lat]),
    );
    const width = map.getCanvas().clientWidth;
    const height = map.getCanvas().clientHeight;
    for (let y = 100; y < height - 120; y += 30) {
      for (let x = Math.round(width * 0.45); x < width - 120; x += 30) {
        if (map.queryRenderedFeatures([x, y]).length > 0) continue;
        if (trains.some((train) => Math.hypot(train.x - x, train.y - y) < 40)) continue;
        return { x, y };
      }
    }
    return null;
  });
  expect(empty).not.toBeNull();
  await page.mouse.click(empty!.x, empty!.y);
  await expect(page.locator('#detail')).toBeHidden();
});

test('camera stays inside Benelux and above the viewport minimum zoom', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same camera constraint; desktop checks the values');
  await openApp(page);
  await page.evaluate(async () => {
    const map = (window as unknown as { __map: MapLibreMap }).__map;
    map.jumpTo({ center: [-60, 10], zoom: 1, pitch: 0 });
    await new Promise<void>((resolve) => {
      map.once('idle', () => resolve());
      window.setTimeout(resolve, 2000);
    });
  });

  const camera = await page.evaluate(() => {
    const map = (window as unknown as { __map: MapLibreMap }).__map;
    const center = map.getCenter();
    return { lng: center.lng, lat: center.lat, zoom: map.getZoom(), minZoom: map.getMinZoom(), pitch: map.getPitch() };
  });

  // MAP_BOUNDS defaults to [2.2, 49.2, 7.6, 53.8].
  expect(camera.lng).toBeGreaterThanOrEqual(2.2 - 0.01);
  expect(camera.lng).toBeLessThanOrEqual(7.6 + 0.01);
  expect(camera.lat).toBeGreaterThanOrEqual(49.2 - 0.01);
  expect(camera.lat).toBeLessThanOrEqual(53.8 + 0.01);
  expect(camera.zoom).toBeGreaterThanOrEqual(camera.minZoom - 0.01);
  expect(camera.pitch).toBeGreaterThanOrEqual(0);
});

test('renders each level of detail at country, city and street zoom', async ({ page, isMobile }) => {
  test.skip(isMobile, 'same rendering; the desktop project captures the screenshots');
  await openApp(page);

  // Re-read the train position before every jump: it keeps moving while we zoom.
  const trainCenter = async (): Promise<[number, number]> =>
    page.evaluate(() => {
      const live = (
        window as unknown as {
          __live?: {
            list(): Array<{ id: string; cancelled: boolean }>;
            latest: Map<string, { lon: number; lat: number }>;
          };
        }
      ).__live;
      const first = live?.list().find((candidate) => !candidate.cancelled);
      const position = first ? live?.latest.get(first.id) : null;
      return (position ? [position.lon, position.lat] : [4.55, 50.72]) as [number, number];
    });

  await jumpTo(page, await trainCenter(), 7.5);
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'docs/screenshots/lod-7.5.png' });

  await jumpTo(page, await trainCenter(), 11);
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'docs/screenshots/lod-11.png' });

  await jumpTo(page, await trainCenter(), 16);
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'docs/screenshots/lod-16.png' });
});

test('mobile layout keeps the filters and attribution usable', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'mobile-only layout');
  await openApp(page);
  await openFilters(page);
  await expect(page.locator('#filter-panel')).toBeVisible();
  await page.locator('#search').fill('1');
  await page.locator('#search-suggestions [data-train]').first().click();
  await expect(page.locator('#detail')).toBeVisible();
  await expect(page.locator('.footer-status')).toBeVisible();
});
