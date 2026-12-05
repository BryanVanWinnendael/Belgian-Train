# Performance

Goal: the map loads fast and clicking a train feels instant. Positions are still estimates; nothing
here changes what is shown, only how quickly it gets there.

> **Data source changed after these measurements.** The numbers below were taken on the GTFS feed
> (M11). Since M12 the server uses only the iRail API: there is no schedule zip to parse or cache, so
> the cold-start items about schedule parsing no longer apply, and startup is loading the saved
> stations/trips plus `data/cache/geometry.bin`. The browser-side numbers and the WS/REST work are
> unaffected. Re-run `npm run perf` for current server numbers.

## How to measure

| Tool | What it gives |
| --- | --- |
| `?perf=1` | On-page panel with boot marks (`config`, `map-created`, `modules`, `style`, `stations`, `first-trains`, `map-ready`), click measures (`click-core`, `click-stops`, `click-geometry`), resource sizes and long tasks. Also exposed as `window.__perf.summary()`. |
| `/api/health` → `perf` | Startup phases, tick p50/p95/p99, WS snapshot raw/gzip bytes, REST timings per route, event-loop delay p99/max. |
| `Server-Timing: app;dur=…` | Server time on every HTTP response (DevTools → Network → Timing). |
| `npm run perf` | Playwright against the production build on port 3201. One run unthrottled, one with Chrome's Fast 4G profile. Each does a cold load, then cold/second/warm train clicks, and records a Chrome trace that includes CPU samples. Writes `test-results/perf/{unthrottled,fast-4g}.json` and `trace-*.json` (open in DevTools → Performance). Soft budget assertions run on the unthrottled run. `PERF_FIXTURE=1` uses the offline fixture feed. |
| `npm run check:size` | Builds the web app and fails if initial JS is over budget. Prints every chunk. |

Headless Chromium falls back to SwiftShader (software WebGL), which makes every frame look slow.
The perf config therefore forces the GPU (`--ignore-gpu-blocklist --enable-gpu --use-angle=default`). Numbers below are
from an RTX 4070 laptop. Run `npm run build:data` first so the PMTiles and geometry cache exist.

**Initial JS** is the entry chunk, its modulepreloads and the MapLibre worker: everything needed
before the first map paint. deck.gl and the trains module are lazy chunks, fetched in parallel with
the config request.

## Budgets and results

Real feed (version 2026-12-03, 50,141 trips), ~190–225 trains running at measurement time.

| Budget | Target | Before | After |
| --- | --- | --- | --- |
| Initial JS | ≤ 700 KB gz | n/a¹ | **490 KB gz** (747.6 KB with lazy chunks) |
| Largest startup request (tiles excepted) | ≤ 500 KB gz | rail-lines GeoJSON 14.5 MB (2.8 MB gz) | **maplibre chunk 251 KB**. `/api/stations` 360 KB → 32 KB |
| WS snapshot at ~1,000 trains | ≤ 100 KB gz | 11.9–14.1 KB gz at ~200 trains² | 13.9–17.8 KB gz at ~200 trains → ~70–90 KB projected |
| Click → core panel | ≤ 100 ms | n/a¹ | **0.1–0.6 ms** |
| Click → stops (warm / cold) | ≤ 300 / 800 ms | REST ~2 ms | warm **0.3–0.5 ms**; cold 20–73 ms unthrottled, 182 ms Fast 4G |
| Click → selected geometry | ≤ 300 ms | no endpoint³ | 20–73 ms unthrottled, 209–270 ms Fast 4G; warm ~1 ms |
| Server cold start (to ready) | ≤ 15 s | 17–23 s | **7.1 s** wall clock, `ready` phase 3.4–4.1 s |
| Event-loop delay p99 | < 50 ms | — | 34–37 ms |
| Tick | < 20 ms | ~3 s (after the code changes, before the Luxon fix) | p50 6.7–7.5 ms, p99 8.8–11.7 ms |

¹ The production build at `483fede` shipped without the MapLibre worker, so the map never loaded in
production. There is no browser baseline to compare against (see "Production worker" below).
² The baseline snapshot leaves out positions; clients computed them. The current one carries the
head lon/lat/bearing, which is why it is slightly larger at the same train count.
³ The baseline drew trips from per-segment requests; `/api/trips/:id/geometry` is new.

Browser boot, latest `npm run perf`:

| Mark (ms from navigation) | Unthrottled | Fast 4G |
| --- | --- | --- |
| first paint | 256 | 744 |
| map created | 194 | 207 |
| style | 263 | 424 |
| first trains | 392 | 818 |
| stations | 412 | 771 (was 2,661 before compression) |
| map ready | 1,124 | 2,563 |

## Confirmed bottlenecks (fixed)

Each one was found in a measurement, fixed, and measured again.

1. **Tick computing 3 s.** `gtfsSecondsToEpoch` created a Luxon `DateTime` for every stop of every
   trip. Memoizing the service-date base (`shared/src/time.ts`) brought it to 33 ms. A time-window
   prefilter in `engine.ts` brought it to ~9 ms. The train count was verified identical with the
   filter disabled.
2. **Geometry cache going stale.** The feed refreshes daily and the cache was keyed on the feed
   version, so after every refresh the first tick ran lazy Dijkstra (`firstTick` 9.5 s, event-loop
   max 10.4 s). The server now falls back to the newest cache's segments, and the precompute is
   incremental (4.7 min instead of 37.6 min).
3. **Uncompressed JSON.** `/api/stations` went out as 360 KB raw, and trip geometry as up to 292 KB.
   `@fastify/compress` (brotli q4 / gzip, threshold 1 KB) cuts that to 32 KB and 95 KB. Fast 4G
   stations dropped from 2,661 ms to 771 ms. PMTiles 206 responses are never encoded (tested).
4. **Startup payload.** The rail-lines GeoJSON (14.5 MB) and buildings GeoJSON (65.8 MB) were
   replaced by PMTiles archives read with HTTP range requests, built in Node (`scripts/pmtiles.ts`).
5. **Snapshot encoding.** The WS protocol uses a dictionary plus numeric arrays, and full-precision
   doubles are rounded (5 decimals for lon/lat, integer metres and degrees).
6. **Cold start parse** (GTFS era; there is no schedule to parse since M12). The parsed schedule is cached with `v8.serialize` + gzip, which took cold
   start from 17–23 s to 7.1 s.
7. **Stale click measures.** The perf panel could report the previous click's `click-stops`. That was
   a measurement bug, not a product bug, but it hid the real cold-click cost.

## Known one-time cost (not fixed)

- **Shader linking, ~1 s main-thread task** at ~+1.4 s on first load. 90% of the CPU samples are in
  luma.gl `_getLinkStatus` during deck.gl's first layer init, which is synchronous shader linking on
  ANGLE/D3D11. Enabling `KHR_parallel_shader_compile` was tried. luma.gl 9.4 then reads the active
  attributes right after linking, so the block only moved into `getProgramParameter`, and the change
  was reverted. The cost comes after first paint and first trains. Chrome's GPU program cache reduces
  it on later visits.
- **Server startup block, ~2.7 s** before `ready`: schedule deserialization plus the first tick. The
  server answers `/api/health` with `ready: false` until it finishes, and the client waits.

## Investigated and not a bottleneck

- Train detail REST: ~2 ms server time, cold or warm, before and after.
- Trip geometry REST: 2–4 ms server time; the cost is transfer, now compressed.
- PMTiles range requests: ~2 ms server time, 20–40 KB per tile range.
- WS snapshot size: well inside budget even when projected to 1,000 trains.
- Steady-state tick: under 12 ms p99, so moving it to a worker thread is not justified.

## Production worker

MapLibre v6 resolves its worker from `import.meta.url` at runtime, which Vite does not rewrite, so
`web/dist` had no worker and the production map never loaded. `web/src/map.ts` now imports the
worker with `?url` and calls `setWorkerUrl` in production builds. Because the GeoJSON endpoints now
refuse large files, `.env.example` points the rail and buildings URLs at the `.pmtiles` files.

## Hardening from review

Viewport messages are validated and throttled. Missed diffs trigger a resync. The dictionary is
capped at 50,000 entries. The snapshot is built and gzipped once per tick. Clients reconnect with
jitter. Failed geometry fetches back off. Details are always refetched after the cached first
paint. Details are in `DECISIONS.md` M11.

## Method notes

- The before numbers come from a git worktree of `483fede` running on the same machine, measured
  with the same train ids at the same time of day as the after numbers.
- Long tasks were attributed with the trace's main-thread CPU profile. Worker-thread samples are in
  the same trace and must be filtered out, otherwise MapLibre tile parsing looks like main-thread
  work.
