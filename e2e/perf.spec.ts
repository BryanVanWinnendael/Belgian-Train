/**
 * `npm run perf`: cold load plus train clicks, unthrottled and with Chrome's Fast 4G
 * profile. Reads the `?perf=1` marks from `window.__perf`, records a Chrome trace and
 * lists main-thread tasks over 50 ms. Results go to test-results/perf/<profile>.json.
 *
 * Budgets (docs/PERFORMANCE.md) are checked with soft assertions on the unthrottled run
 * so every number is still printed when one fails; Fast 4G is reported for comparison.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from 'playwright/test';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Health } from '@belgiantrain/shared';

interface Summary {
  marks: Record<string, number>;
  measures: Record<string, number>;
  resources: Record<string, { count: number; transfer: number; decoded: number }>;
  largest: Array<{ url: string; type: string; transfer: number; decoded: number }>;
  longTasks: { count: number; totalMs: number };
  firstPaintMs: number;
}

interface Live {
  selectedId: string | null;
  list(): Array<{ id: string; cancelled: boolean }>;
  latest: Map<string, { lon: number; lat: number }>;
}

// Chrome DevTools "Fast 4G" preset: 9 Mbit/s down, 1.5 Mbit/s up, 165 ms RTT.
const FAST_4G = { offline: false, latency: 60 * 2.75, downloadThroughput: (9e6 / 8) * 0.9, uploadThroughput: (1.5e6 / 8) * 0.9 };
const OUT = 'test-results/perf';

const summary = (page: Page) => page.evaluate(() => (window as unknown as { __perf: { summary(): Summary } }).__perf.summary());

async function waitForMeasure(page: Page, name: string, timeoutMs: number): Promise<number | null> {
  try {
    await page.waitForFunction(
      (measure) => (window as unknown as { __perf?: { summary(): Summary } }).__perf?.summary().measures[measure] !== undefined,
      name,
      { timeout: timeoutMs },
    );
    return (await summary(page)).measures[name] ?? null;
  } catch {
    return null;
  }
}

/** Clicks the n-th running train (or the train with this id) on the map; returns the opened id. */
async function clickTrain(page: Page, pick: number | string): Promise<string> {
  const target = await page.evaluate((choice) => {
    const live = (window as unknown as { __live: Live }).__live;
    const running = live.list().filter((train) => !train.cancelled && live.latest.has(train.id));
    const train =
      typeof choice === 'string' ? running.find((item) => item.id === choice) : running[choice % running.length];
    return train ? { id: train.id, ...live.latest.get(train.id)! } : null;
  }, pick);
  expect(target, 'a running train to click').not.toBeNull();
  await page.evaluate(async ({ lon, lat }) => {
    const map = (window as unknown as { __map: MapLibreMap }).__map;
    map.jumpTo({ center: [lon, lat], zoom: 8.5 });
    await new Promise<void>((resolve) => {
      map.once('idle', () => resolve());
      window.setTimeout(resolve, 3000);
    });
  }, target!);
  const point = await page.evaluate((id) => {
    const map = (window as unknown as { __map: MapLibreMap }).__map;
    const position = (window as unknown as { __live: Live }).__live.latest.get(id);
    return position ? map.project([position.lon, position.lat]) : null;
  }, target!.id);
  await page.mouse.click(point!.x, point!.y);
  await expect(page.locator('#detail')).toBeVisible();
  // The pixel can hit a neighbouring train; report what was actually opened.
  return page.evaluate(() => (window as unknown as { __live: Live }).__live.selectedId ?? '');
}

/** Main-thread tasks longer than 50 ms from a Chrome trace. */
function longTasksFromTrace(trace: Buffer): number[] {
  const events = (JSON.parse(trace.toString('utf8')) as { traceEvents: Array<Record<string, unknown>> }).traceEvents;
  const mainThreads = new Set(
    events
      .filter((event) => event.name === 'thread_name' && (event.args as { name?: string })?.name === 'CrRendererMain')
      .map((event) => `${event.pid}:${event.tid}`),
  );
  return events
    .filter((event) => event.name === 'RunTask' && mainThreads.has(`${event.pid}:${event.tid}`))
    .map((event) => Number(event.dur ?? 0) / 1000)
    .filter((ms) => ms > 50)
    .sort((a, b) => b - a);
}

for (const profile of ['unthrottled', 'fast-4g'] as const) {
  test(`cold load and train clicks (${profile})`, async ({ browser, request }) => {
    mkdirSync(OUT, { recursive: true });
    // Fresh context = empty HTTP cache, i.e. a first visit.
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    if (profile === 'fast-4g') await cdp.send('Network.emulateNetworkConditions', FAST_4G);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    // The CPU profiler category attributes long tasks to functions (see docs/PERFORMANCE.md).
    await browser.startTracing(page, {
      categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-v8.cpu_profiler'],
    });
    const started = Date.now();
    await page.goto('/?perf=1');
    await expect(page.locator('#loading')).toHaveCount(0, { timeout: 120_000 });
    const firstTrains = await waitForMeasure(page, 'first-trains', 60_000);
    const wallReadyMs = Date.now() - started;
    const load = await summary(page);
    const renderer = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown';
    });

    // Click 1: nothing cached client-side (cold). Click 2: another train. Click 3: back to the
    // first train, served from the client detail cache (warm).
    const clicks: Array<Record<string, number | string | null>> = [];
    const ids: string[] = [];
    for (const [label, index] of [['cold', 0], ['second', 1], ['warm', 0]] as const) {
      if (label !== 'cold') {
        await page.locator('#close-detail').click();
        await expect(page.locator('#detail')).toBeHidden();
      }
      const id = await clickTrain(page, label === 'warm' ? ids[0]! : index);
      ids.push(id);
      const core = await waitForMeasure(page, 'click-core', 5_000);
      const stops = await waitForMeasure(page, 'click-stops', 10_000);
      const geometry = await waitForMeasure(page, 'click-geometry', 10_000);
      const composition = await waitForMeasure(page, 'click-composition', label === 'cold' ? 8_000 : 2_000);
      clicks.push({ label, id, core, stops, geometry, composition });
    }
    const after = await summary(page);
    const trace = await browser.stopTracing();
    writeFileSync(`${OUT}/trace-${profile}.json`, trace);
    const traceLongTasks = longTasksFromTrace(trace);

    const health = (await (await request.get('/api/health')).json()) as Health;
    const result = {
      profile,
      renderer,
      wallReadyMs,
      measures: load.measures,
      firstPaintMs: load.firstPaintMs,
      resources: after.resources,
      largest: after.largest,
      longTasks: { observer: after.longTasks, traceOver50ms: traceLongTasks.length, top: traceLongTasks.slice(0, 5) },
      clicks,
      server: {
        activeTrains: health.activeTrains,
        phases: health.perf?.phases,
        tick: health.perf?.tick,
        eventLoop: health.perf?.eventLoop,
        ws: health.perf?.ws,
        rest: health.perf?.rest,
      },
    };
    writeFileSync(`${OUT}/${profile}.json`, JSON.stringify(result, null, 2));
    console.log(`\n=== perf ${profile} ===`);
    console.log(JSON.stringify({ ...result, server: { ...result.server, rest: undefined } }, null, 2));

    expect(errors).toEqual([]);
    expect(firstTrains).not.toBeNull();
    if (profile === 'unthrottled') {
      const cold = clicks[0]!;
      const warm = clicks[2]!;
      expect.soft(Number(cold.core), 'click → core panel ≤100 ms').toBeLessThanOrEqual(100);
      expect.soft(Number(cold.stops), 'click → stops cold ≤800 ms').toBeLessThanOrEqual(800);
      expect.soft(Number(warm.stops), 'click → stops warm ≤300 ms').toBeLessThanOrEqual(300);
      expect.soft(Number(cold.geometry), 'click → selected geometry ≤300 ms').toBeLessThanOrEqual(300);
      const snapshotGz = health.perf?.ws.snapshotGzipBytes ?? 0;
      expect.soft(snapshotGz, 'WS snapshot ≤100 KB gzip').toBeLessThanOrEqual(100 * 1024);
      expect.soft(health.perf?.eventLoop.p99Ms ?? 0, 'event-loop p99 <50 ms').toBeLessThan(50);
      expect.soft(health.perf?.tick.p99 ?? 0, 'engine tick p99 <20 ms').toBeLessThan(20);
      for (const entry of after.largest.filter((item) => item.type !== 'tiles')) {
        expect.soft(entry.transfer, `${entry.url} ≤500 KB transferred`).toBeLessThanOrEqual(500 * 1024);
      }
    }
    await context.close();
  });
}
