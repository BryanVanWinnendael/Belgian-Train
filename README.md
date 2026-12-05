# Live map of Belgian trains (SNCB/NMBS)

Shows running SNCB/NMBS trains on an interactive BeRails-like map. All train data — stations,
timetables, delays, cancellations and compositions — comes from the [iRail API](https://docs.irail.be).
Positions and speeds are **estimated** from the scheduled times plus the reported delays — there is no
public train GPS feed. The UI says so in the footer and detail panel.

Trains use three levels of detail: a dot when zoomed out, an upright line-number pill at city zoom,
and true-scale 3D cars (with real iRail compositions) at street zoom.

> **Be a good iRail citizen:** iRail is a free community API. Set `IRAIL_USER_AGENT` to your own
> app name, website and contact address, stay within the configured request rate (max 3 req/s), and
> consider supporting the project ([docs.irail.be](https://docs.irail.be)).

## Status

Milestone 12 — iRail only. The GTFS / GTFS-RT pipeline is gone; the server builds the timetable from
iRail liveboards and vehicle journeys under one configurable request budget. Everything else remains:
the position engine, rail-following geometry, the MapLibre + deck.gl map, search/detail/follow,
compositions, Docker packaging and end-to-end tests.
Decisions that are not obvious from the code are in [`DECISIONS.md`](./DECISIONS.md).

## Quick start

```bash
npm install
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
npm run check             # type-check, lint, unit + integration tests
npm run dev               # server on :3001, web on :5173
```

The server loads `.env` automatically when started from the repo and talks to `api.irail.be`. Trains
appear as they are discovered: the first ones within seconds, the whole network within a few minutes
(see [iRail feed](#iRail-feed)). For an offline demo, set:

```dotenv
IRAIL_FIXTURE=fixtures/irail.json
DEMO_TIME=08:15
```

The fixture answers the same iRail endpoints offline with six trips (including a 24:20 arrival).
`DEMO_TIME` anchors the clock at 08:15 Brussels time on startup and then runs in real time, so the
fixture trips are visible.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Server + Vite dev server with HMR and `/api` + `/ws` proxy |
| `npm run check` | Type-check, ESLint, Vitest (unit + server integration) and the web size budget |
| `npm run check:size` | Build the web bundle and fail if a JS/CSS file >500 KB gz or initial JS >700 KB gz |
| `npm run test:e2e` | Playwright smoke tests on dedicated ports (3101/5174), desktop and mobile |
| `npm run build:data` | `build:pmtiles` + `build:geometry`: PMTiles for rails/buildings and a warmed geometry cache in `data/` (not committed) |
| `npm run perf` | Playwright perf run on the production build (port 3201), unthrottled + Fast 4G, writes `test-results/perf/`. `PERF_FIXTURE=1` uses the offline iRail fixture. See `docs/PERFORMANCE.md` |
| `npm run build` | Build shared, server and the static web bundle |
| `npm run start -w @belgiantrain/server` | Run the built server; it also serves `web/dist` |
| `npm run load-test -- 50 8` | 50 WebSocket clients for 8 s, reports snapshot latency and throughput |
| `npm run rail-graph -- --in data/rail-belgium.json --out data/rail-graph.json` | Build the OSM rail graph (and `rail-lines.geojson`), snapping iRail stations |
| `npm run style:build` | Regenerate `web/public/style/belgian.light.json` and `belgian.dark.json` from the committed Liberty base and palettes |
| `npm run composition-stats` | Summarise cached iRail compositions to fill `config/composition-defaults.json` |
| `npx tsx scripts/geometry-debug.ts BE.NMBS.008814001 BE.NMBS.008821006 --geojson data/bru-ant.geojson` | Print the resolved geometry for a station pair and export it |

Playwright needs its browser once: `npx playwright install chromium`.

## Architecture

```
api.irail.be ─> token bucket (IRAIL_MAX_RPS) ─> iRail feed ─> trips (in memory) ─> position engine ─> REST + WebSocket ─> browser
  stations, liveboards,                          │                                       │
  vehicles, compositions                         └─ warms rail geometry ─────────────────┘
```

- `shared/` — pure TypeScript: API types, service-day time maths (including >24:00 and DST),
  geometry, and the single `positionAt` interpolation used by server tests and the browser animation.
- `server/` — Fastify. The iRail client (rate limit, User-Agent, 429 backoff), the feed scheduler
  that turns liveboards and vehicle journeys into trips, the position engine, geometry (OSM graph →
  straight fallback), compositions, REST and a WebSocket that sends a snapshot on connect and diffs
  once per second.
- `web/` — Vite + MapLibre GL JS 6 + deck.gl 9 (interleaved). The browser only receives state
  changes; positions, trails and camera follow are animated locally at the display refresh rate.
- `fixtures/` — `irail.json`, a hand-written offline iRail stand-in (5 stations, 6 trips, a delay and
  a cancellation), and a synthetic OSM rail extract.
- `data/` — rail graph, geometry cache, saved iRail stations/trips and composition cache (gitignored).

## iRail feed

There is no full timetable download, so the server builds one from iRail, **one request at a time**
through a single token bucket shared with the composition fetcher:

- **Liveboards** (`/v1/liveboard`) of Belgian stations discover departing trains. The station that has
  waited longest, weighted by how busy it is, goes first; none is read more than once a minute.
- **Vehicles** (`/v1/vehicle`) give each new train's full stop list with per-stop delays and
  cancellations. Newly discovered trains are fetched earliest-departure first.
- **Refreshes**: when nothing new is waiting, the running (or about-to-depart) train with the oldest
  data is fetched again, at most once a minute per train.

`IRAIL_MAX_RPS` (default 2, capped at iRail's documented 3 requests/second) is the accuracy knob:
higher means every loop is shorter, so delays are fresher and new trains appear sooner; lower is
gentler on iRail but the data gets older. The health pill shows how old the oldest running train's
data is (`iRail live · ≤N min old`); its tooltip shows trips, stations, the request rate and the
liveboard cycle. A `429` pauses every request for the `Retry-After` period.

In live mode the station list and known trips are saved to `data/irail-stations.json` and
`data/irail-trips.json`, so a restart shows trains immediately and only refreshes them.

The WebSocket payloads are small: a snapshot on connect and then only changed trains. The client
derives its clock offset from `serverNowMs`, so a slow browser clock does not move trains.

## Map

The map is restricted to the Benelux: `MAP_BOUNDS` defaults to `2.2,49.2,7.6,53.8` and a
viewport-aware `minZoom` is recomputed on resize, so panning or zooming out cannot leave the region.
`OUTSIDE_MODE=fade` (default) covers everything outside BE/NL/LU with a palette-tinted mask built from
Natural Earth (`web/public/data/benelux-mask.geojson`); `hide` makes it opaque and `none` disables it.
The mask and country outlines are committed, so the app works without a build step.

The style is generated, not fetched at runtime: `web/src/style/liberty.base.json` is the committed
OpenFreeMap Liberty style, and `npm run style:build` overrides its paint with
`palette.light.ts` / `palette.dark.ts`. Dark mode is remembered in `localStorage` and otherwise follows
`prefers-color-scheme`; switching calls `map.setStyle` with the other generated file. Liberty's own
rail layers are hidden, because the app draws its own OSM rail layer.

`START_PITCH=0` and `ALLOW_FLAT=true` (defaults) open the map flat with a **3D/2D** button in the
right-hand control stack. Set `ALLOW_FLAT=false` to remove the toggle and enforce `MIN_PITCH=30`.
`PROJECTION=mercator|globe` picks the projection (globe is experimental in deck.gl). `TERRAIN=false`
by default. Buildings and rail details appear only when pitched or zoomed in far enough.

### Trains and stations

Train markers have three levels of detail:

1. **Dot** below zoom 9.5 — no text, faded between 9 and 9.5.
2. **Numbered pill** at city zoom — horizontal and upright so it reads at any track bearing, coloured
   per line with a white outline.
3. **True-scale cars** once the projected length reaches `CAR_LOD_MIN_PX` (28 px) — real unit lengths
   from iRail minus a 0.4 m gap, `CAR_WIDTH_M=2.9`, `CAR_HEIGHT_M=4`, following the curved trip
   polyline, with a floating label. Cross-fades over the last 8 px, capped at `MAX_CAR_TRAINS=400`.

Line colours come from `web/src/style/line-colors.json`; unknown lines get a deterministic fallback
colour. Delayed trains get an amber/red ring and badge, cancelled trains are hidden, and estimated
compositions are drawn slightly transparent. The selected train can show its remaining route.

Stations come from the iRail station list: white circles with a grey outline, radius from how many
known trains stop there, labels from zoom 9 (major) and 12 (all). Clicking a station opens a popup with upcoming
departures derived from the trains already in memory — no extra request.

The right-hand stack holds compass, 3D/2D, dark mode, layers, locate, fullscreen and zoom. The
top-left count pill opens search, category filters, a delayed-only switch and the train list. Map
attribution is the compact “i” bottom-right; the data attribution is in the footer.

## Using the map

- **Search** matches the train label, headsign and current/next station.
- **Category** and **delay** filters live in the top-left count-pill dropdown. The selected train stays
  on the map even when a filter would hide it.
- Click a marker or a row for predicted arrival/departure per stop, the delay against the timetable,
  the train composition, and a note when the route is an approximate straight line.
- **Follow** keeps the camera on the selected train; dragging the map turns follow off.
- **Layers** toggles stations, rail lines, train labels, 3D buildings, the selected route highlight and
  the OpenRailwayMap overlay (on by default; toggle it in the layers menu).

## Rail composition (iRail)

Real unit lengths come from the iRail composition API
(`/v1/composition?format=json&id=<id>&date=<ddmmyy>`). A train is mapped from its label
(`IC 3033` → `IC3033`; a `BE.NMBS.` prefix is stripped). Requests are:

- **rate-limited** by the same token bucket as the timetable feed (`IRAIL_MAX_RPS`), so the
  process never exceeds the configured rate in total, with `429 Retry-After` backoff;
- **viewport-prioritised**: the browser reports its bounds once per second and only trains visible at
  `COMPOSITION_FETCH_MIN_ZOOM` (12) are queued;
- **cached** per `(train id, service date)` with separate TTLs before departure, while running, and for
  negative results; in-flight requests are deduped;
- **optional in the background** (`COMPOSITION_BACKGROUND=false` by default) and can be killed with
  `COMPOSITION_ENABLED=false`.

When no real composition is known, the app draws a placeholder from `config/composition-defaults.json`
(marked “estimated” in the detail panel). Run `npm run composition-stats` after the server has cached
some responses to replace those guesses with medians per category. Set `IRAIL_USER_AGENT` to a real
contact for a deployment. Multi-segment compositions are parsed; the first segment is drawn and the
count is reported.

## Rail geometry

Every station pair is resolved in this order and the level is logged:

1. **OSM rail graph** — shortest path between the two stations snapped to `data/rail-graph.json`.
2. **Straight line** — flagged `approximate`; the UI says so in the train detail panel.

Routed pairs are stored in `data/cache/geometry.bin` (saved every 5 minutes and on shutdown) and
the file only grows, because iRail station ids do not change. The feed routes every segment of a new
trip before publishing it, so Dijkstra does not run on the 1 Hz tick.

At startup the server logs whether the graph exists (and warns loudly when it is missing or looks
like the tiny demo fixture) and how many cached segments it loaded. Each new segment logs its level,
point count, length and running totals:

```
geometry: rail graph found (17.7 MB) at .../data/rail-graph.json; loading lazily
geometry osm BE.NMBS.008814001 → BE.NMBS.008821006: 983 pts, 47.5 km; totals osm=1 straight=0
```

When a station does not snap, the log shows its id, name and distance to the nearest rail node.
When two snapped stations are in different graph components, it logs both component sizes. Force
straight lines for debugging or deterministic screenshots with `GEOMETRY_MODE=straight`
(default `auto`).

### Build a real Belgium graph

The rail graph is generated, not committed (`data/` is gitignored). A checkout without
`data/rail-graph.json` — or with the eight-node fixture graph — sends almost every real segment
down the straight-line fallback, and startup warns about it. Build the real graph from
OpenStreetMap:

```bash
# Overpass JSON for all Belgian railway ways (fastest reproducible path)
curl --data-urlencode "data@data/overpass-rail.ql" \
  -H "Accept: application/json" -H "User-Agent: belgiantrain-dev/0.1" \
  -o data/rail-belgium.json https://overpass-api.de/api/interpreter

npx tsx scripts/build-rail-graph.ts \
  --in data/rail-belgium.json --out data/rail-graph.json \
  --lines-out data/rail-lines.geojson
```

Stations are pre-snapped from `--stations <file>` (an iRail fixture or `data/irail-stations.json`),
else from the server's saved station list, else from one `/v1/stations` request.

Alternatively convert a Geofabrik PBF first; the converter needs `python -m pip install osmium`:

```bash
python scripts/osm-pbf-to-rail-json.py data/belgium-latest.osm.pbf data/rail-belgium.json
```

The build prints way/node/edge counts and the snapped-station ratio, warns below 50% (stations
abroad in the iRail list never snap), and deletes the stale `data/cache/geometry.bin`, since routes
are only valid for the graph they were computed on. Only routable `railway=*` lines are routed over;
yards, sidings, spurs and abandoned lines are excluded from the graph (but kept in
`rail-lines.geojson` for drawing). After a new graph, `npm run build:geometry` re-routes every
station pair of the trips in `data/irail-trips.json` ahead of time.

### Diagnose one corridor

```bash
npx tsx scripts/geometry-debug.ts BE.NMBS.008814001 BE.NMBS.008821006 --geojson data/bru-ant.geojson
```

(`npm run geometry:debug -- ...` also exists, but npm on Windows can drop `--` flags.) Add
`--stations fixtures/irail.json` to work offline against the fixture stations.

It prints the geometry level, point count, length, approximate flag, graph size, snap distance and
connected component for both stations, and optionally exports the polyline as GeoJSON.

### Before/after: Brussels–Antwerp

With `GEOMETRY_MODE=straight` the train sits off the tracks and the trail is a chord; with the real
graph (`GEOMETRY_MODE=auto`) it follows the line through Mechelen. The offline fixture's `IC 3033`
at `DEMO_TIME=08:25` makes both shots reproducible.

![Straight-line fallback](docs/screenshots/geometry-before.jpg)
![OSM rail path](docs/screenshots/geometry-after.jpg)


## Building heights (optional, heavy)

Building extrusions can use real heights instead of the basemap default. The pipeline is offline;
the app only serves a ready tileset.

- **Quick win (Overture)**: `python scripts/extract-overture-buildings.py --bbox 2.5,49.45,6.45,51.55 --out data/buildings.geojson`
  (release 2026-11-18.0; ODbL). Coverage of measured heights is low (~5%); the rest is estimated
  from floors or an 8 m default, with `height_src = estimated`.
- **Flanders (GRB 3D)**: download the "3D GRB" LOD1 blocks from Digitaal Vlaanderen (login required),
  then `python scripts/normalize-buildings.py --in grb3d.* --crs EPSG:31370 --height-field roof_z
  --ground-field ground_z --src grb3d --out data/buildings-flanders.geojson`.
  Attribution: "Bron: Grootschalig Referentie Bestand Vlaanderen, Digitaal Vlaanderen".
- **Wallonia**: PICC footprints; heights from a ready 3D product if available, otherwise LiDAR
  2021-2022 (surface minus terrain, 90th percentile). Use `normalize-buildings.py` with the height
  field, or raster zonal stats in a notebook.
- **Brussels**: research outcome documented in DECISIONS.md; falls back to Overture/OSM if no free
  height product is found.
- **Merge**: `python scripts/merge-buildings.py --inputs <flanders> <wallonia> <brussels> <overture>
  --out data/buildings-merged.geojson --report data/buildings-qa.txt`
  then `python scripts/qa-buildings.py --in data/buildings-merged.geojson`.
- Convert to PMTiles for production: `npm run build:pmtiles` turns `data/buildings.geojson`
  (z13–15) and `data/rail-lines.geojson` (z5–14) into `data/*.pmtiles` in Node, no tippecanoe
  needed. The defaults `BUILDING_TILES_URL=/api/buildings.pmtiles` and
  `RAIL_LINES_URL=/api/rail-lines.pmtiles` serve them with HTTP range requests.

Attribution for each source is added through the MapLibre source's `attribution` field.

Copy `.env.example` to `.env`; every variable is documented there. The important groups:

- **iRail** — `IRAIL_MAX_RPS` (default 2, max 3), `IRAIL_USER_AGENT` (required by iRail: app,
  website and contact), `IRAIL_BASE_URL` (also what the mocked composition test points at) and
  `IRAIL_FIXTURE` for offline mode.
- **Clock** — `DEMO_TIME` is dev-only; leave it empty in production.
- **Map / engine / geometry** — map style files, terrain, pitch/2D mode, `MAP_BOUNDS`,
  `OUTSIDE_MODE`, speed cap, snap distance, pre-departure window, and `GEOMETRY_MODE`
  (`auto`/`straight`).
- **Train rendering** — `CAR_LOD_MIN_PX`, `CAR_WIDTH_M`, `CAR_HEIGHT_M`, `MAX_CAR_TRAINS`,
  `DEFAULT_UNIT_LENGTH_M`.
- **iRail compositions** — `COMPOSITION_ENABLED`, `COMPOSITION_BACKGROUND`,
  `COMPOSITION_FETCH_MIN_ZOOM` and the three cache TTLs.

### Known limits

- iRail has no bulk timetable, so after a cold start (no `data/irail-*.json`) the map fills up over
  the first liveboard cycle: roughly the number of Belgian stations divided by the request rate.
- Vehicle ids are `BE.NMBS.<type><number>`; the service date of a train found on a liveboard shortly
  after midnight is guessed as the previous day and corrected by the vehicle response.
- Buses and other replacement services on liveboards are ignored.
- The browser only calls same-origin `/api` and `/ws`; it never talks to iRail directly.

## Production

The server serves `web/dist` itself when it exists, so one process and one port are enough.

```bash
npm run build
PORT=3001 IRAIL_USER_AGENT="myapp/1.0 (https://example.org; me@example.org)" node server/dist/index.js
```

Docker (offline demo):

```bash
docker build -t belgian-train-map .
docker run --rm -p 3001:3001 \
  -e IRAIL_FIXTURE=fixtures/irail.json \
  -e DEMO_TIME=08:15 \
  belgian-train-map
# http://localhost:3001
```

For live data drop `IRAIL_FIXTURE`/`DEMO_TIME` and set `IRAIL_USER_AGENT`. Mount `data/` as a
writable volume so the geometry cache and saved iRail state survive restarts (and add the rail graph
there). The image has a health check on `/api/health`.

Caching: stations 1 h, geometry 24 h, config 60 s, health `no-store`. Security headers are minimal
(`nosniff`, referrer policy). A reverse proxy should add TLS and a CSP if you deploy publicly; the
map pulls tiles from `tiles.openfreemap.org` and `s3.amazonaws.com`.

## Scale and limits

This is a single-process, in-memory design chosen for a public map with a few hundred trains.

- State is today's and yesterday's trips from iRail plus derived train views: a few thousand trips,
  a few MB in memory.
- WebSocket work is one diff per second, only when something changed, and only to connected clients.
  Per-client backpressure is bounded (a client that stops reading is skipped, then terminated after
  a missed heartbeat), which keeps one slow consumer from growing server memory.
- Geometry: routed station pairs persist in `data/cache/geometry.bin`; new pairs are routed when a
  trip is first seen, before it is published, never on the tick or request path.
- Measured locally with the offline fixture: 50 clients connect in ~0.25 s, snapshot p95 ~220 ms,
  ~0.5 KiB per client for the initial snapshot. Re-run `npm run load-test -- 200 10` against your
  deployment for a realistic number; the result depends on feed size and machine.
- The browser bundle is split into MapLibre (initial, with its worker) and deck.gl (lazy). Sizes and
  budgets are in `docs/PERFORMANCE.md`.
- No horizontal scaling: two server instances would each poll iRail (and share the per-IP limit if
  on one host). Use one instance or add shared state before scaling out.

## Tests

- Unit: service-day times over 24 h and 2026 DST dates, iRail parsing (liveboards, vehicles,
  buses, cancellations, service dates), the client (User-Agent, 429 backoff, rate clamp), the feed
  scheduler (discovery, one request per step, persistence), predictions from reported delays,
  interpolation/bearing/speed cap, midnight/dwell, OSM parsing, graph snapping/shortest path/fallback,
  the persistent geometry cache, LOD cross-fades, per-car placement, palette contrast.
- Integration: real Fastify server on the offline iRail fixture — REST, WebSocket snapshot/diff,
  per-trip geometry, stations with importance, train detail, and a mocked iRail composition server
  (parsing, id mapping, token bucket/429, cache TTL, kill switch).
- E2E: Playwright desktop and mobile — map/style load, live count, filters, detail/follow,
  3D/2D and dark-mode toggles, Benelux bounds/min zoom, mobile sheet layout, and LOD screenshots at
  zoom 7.5/11/16 in `docs/screenshots/`.

`npm run check` does not launch a browser; `npm run test:e2e` does.

## Data attribution

All train data comes from the iRail API (operated by the Belgian open-data community, based on
SNCB/NMBS data). The UI footer shows `Source: iRail API · SNCB/NMBS` plus a statement that
positions and speeds are estimated. Map data: OpenFreeMap / OpenMapTiles / OpenStreetMap, shown by
MapLibre's attribution control; Benelux outlines come from Natural Earth (public domain). Check the
current terms on [docs.irail.be](https://docs.irail.be) before publishing, stay within the request
limit, and keep all attribution visible if you fork this project.
