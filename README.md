# Live 3D map of Belgian trains (SNCB/NMBS)

Shows running SNCB/NMBS trains on an interactive 3D map. Positions and speeds are **estimated**
from the timetable plus GTFS-Realtime delays — there is no public train GPS feed. The UI says so in
the header, footer and detail panel.

> **Licence check required before publishing:** SNCB's GTFS and GTFS-RT data are free but require a
> signed licence agreement. The owner must read and accept the current licence terms on
> [belgiantrain.be](https://www.belgiantrain.be) before making this site public. The API key must
> stay on the backend; never put it in the browser bundle or commit it.

## Status

Milestone 7 — hardened and production-ready. All seven milestones are implemented: static GTFS
ingest, the schedule/delay position engine, GTFS-RT + mock mode, rail-following geometry, the 3D
map, search/detail/follow, Docker packaging and end-to-end tests. Decisions that are not obvious
from the code are in [`DECISIONS.md`](./DECISIONS.md).

## Quick start

```bash
npm install
npm run fixtures
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
npm run check             # type-check, lint, unit + integration tests
npm run dev               # server on :3001, web on :5173
```

The server loads `.env` automatically when started from the repo. For the tiny fixture feed, set:

```dotenv
GTFS_STATIC_PATH=fixtures/gtfs.zip
MOCK_REALTIME=true
DEMO_TIME=08:15
```

`DEMO_TIME` anchors the clock at 08:15 Brussels time on startup and then runs in real time, so the
six fixture trips are visible. Without it, the fixture feed is almost always outside its few minutes
of service.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Server + Vite dev server with HMR and `/api` + `/ws` proxy |
| `npm run check` | Type-check, ESLint and Vitest (unit + server integration) |
| `npm run test:e2e` | Playwright smoke tests on dedicated ports (3101/5174), desktop and mobile |
| `npm run build` | Build shared, server and the static web bundle |
| `npm run start -w @belgiantrain/server` | Run the built server; it also serves `web/dist` |
| `npm run load-test -- 50 8` | 50 WebSocket clients for 8 s, reports snapshot latency and throughput |
| `npm run rail-graph -- --in data/rail-belgium.json --out data/rail-graph.json --gtfs data/static.gtfs.zip` | Build the OSM rail graph (and `rail-lines.geojson`) |
| `npx tsx scripts/geometry-debug.ts BRU ANT --gtfs fixtures/gtfs.zip --geojson data/bru-ant.geojson` | Print the resolved geometry for a stop pair and export it |
| `npm run fixtures` | Rebuild `fixtures/gtfs.zip` from `fixtures/gtfs/` |

Playwright needs its browser once: `npx playwright install chromium`.

## Architecture

```
SNCB static GTFS ─┐
                  ├─> GTFS store (in memory) ─> position engine ─> REST + WebSocket ─> browser
SNCB GTFS-RT   ───┘          │                       │                                  │
(mock / live / schedule)     └─ service calendar     └─ rail geometry ──────────────────┘
```

- `shared/` — pure TypeScript: API types, GTFS time maths (including >24:00 and DST), geometry,
  and the single `positionAt` interpolation used by server tests and the browser animation.
- `server/` — Fastify. GTFS zip parsing, the in-memory store, GTFS-RT protobuf decoding, delay
  propagation, the position engine, geometry (shapes → OSM graph → straight fallback), REST and a
  WebSocket that sends a snapshot on connect and diffs once per second.
- `web/` — Vite + MapLibre GL JS 6 + deck.gl 9 (interleaved). The browser only receives state
  changes; positions, trails and camera follow are animated locally at the display refresh rate.
- `fixtures/` — a hand-written 6-trip feed (including a 24:20 trip) and a synthetic OSM rail extract.
- `data/` — downloaded feed cache, rail graph and route cache (gitignored).

The WebSocket payloads are small: a snapshot on connect and then only changed trains. The client
derives its clock offset from `serverNowMs`, so a slow browser clock does not move trains.

## Map

OpenFreeMap's Liberty style, a Terrarium DEM for terrain, MapLibre sky and extruded buildings.
Trains are lifted by sampled terrain height. Globe is the default projection; one button switches to
Mercator. **OpenRailwayMap overlay (optional).** The toggle in the header adds a raster overlay from
`tiles.openrailwaymap.org`. Its public tile server usage policy was not verified; check it (or
self-host) before deploying with real traffic. The tile URL and size are config (`OPENRAILWAYMAP_STYLE`,
`OPENRAILWAYMAP_TILE_SIZE`). Attribution: OpenStreetMap contributors and OpenRailwayMap (CC-BY-SA 2.0).
dev worker fails to load (see `DECISIONS.md`).

## Using the map

- **Search** matches the train label, headsign and current/next station.
- **Category** and **delay** chips filter the list. The selected train stays on the map even when a
  filter would hide it.
- Click a marker or a row for predicted arrival/departure per stop, the delay against the timetable,
  and a note when the route is an approximate straight line.
- **Follow** keeps the camera on the selected train; dragging the map turns follow off.

## Rail geometry

Every segment is resolved in this order and the level is logged:

1. **`shapes.txt`** — the trip's shape, cut between the two stops with `shape_dist_traveled`
   (or nearest shape point when the feed has no distances).
2. **OSM rail graph** — shortest path between the two stations snapped to `data/rail-graph.json`.
3. **Straight line** — flagged `approximate`; the UI says so in the train detail panel.

At startup the server logs how many shapes the feed has, whether the graph exists (and warns
loudly when it is missing or looks like the tiny demo fixture), and the preference order. Each new
segment logs its level, point count, length and running totals:

```
geometry: 0 shape(s) from shapes.txt, 0/... trips have shape_id
geometry: rail graph found (17.7 MB) at .../data/rail-graph.json; loading lazily
geometry osm BRU → ANT: 983 pts, 47.5 km; totals shape=0 osm=1 straight=0
```

When a stop does not snap, the log shows the stop id, name and distance to the nearest rail node.
When two snapped stops are in different graph components, it logs both component sizes. Force a
level for debugging or deterministic screenshots with `GEOMETRY_MODE=shape|osm|straight`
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
  --lines-out data/rail-lines.geojson --gtfs data/static.gtfs.zip
```

Alternatively convert a Geofabrik PBF first; the converter needs `python -m pip install osmium`:

```bash
python scripts/osm-pbf-to-rail-json.py data/belgium-latest.osm.pbf data/rail-belgium.json
```

The build prints way/node/edge counts and the snapped-station ratio, warns below 50%, and deletes
the stale `data/rail-routes.json` cache. For Belgium the result is roughly 324k nodes, 328k edges
and 2767/2819 stations snapped within 300 m. Route paths are cached per stop pair in
`data/rail-routes.json`. Only routable `railway=*` lines are routed over; yards, sidings, spurs and
abandoned lines are excluded from the graph (but kept in `rail-lines.geojson` for drawing).

### Diagnose one corridor

```bash
npx tsx scripts/geometry-debug.ts BRU ANT --gtfs fixtures/gtfs.zip --geojson data/bru-ant.geojson
```

(`npm run geometry:debug -- ...` also exists, but npm on Windows can drop the `--gtfs` flag.)

It prints the geometry level, point count, length, approximate flag, graph size, snap distance and
connected component for both stops, and optionally exports the polyline as GeoJSON.

### Before/after: Brussels–Antwerp

With `GEOMETRY_MODE=straight` the train sits off the tracks and the trail is a chord; with the real
graph (`GEOMETRY_MODE=osm`) it follows the line through Mechelen. The fixture feed's `IC3033` at
`DEMO_TIME=08:25` makes both shots reproducible.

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
- Convert to PMTiles for production: `tippecanoe -o data/buildings.pmtiles --minimum-zoom=12
  --maximum-zoom=15 data/buildings-merged.geojson` (install tippecanoe via your package manager).
  Set `BUILDING_TILES_URL=/api/buildings` to serve it.

Attribution for each source is added through the MapLibre source's `attribution` field.

Copy `.env.example` to `.env`; every variable is documented there. The important groups:

- **SNCB access** — `SNCB_GTFS_STATIC_URL`, `SNCB_GTFS_RT_TRIP_UPDATES_URL`, `SNCB_API_KEY`.
  The key is sent only as the `Ocp-Apim-Subscription-Key` header from the server. `GTFS_STATIC_PATH`
  takes precedence over the download URL.
- **Modes** — with no real-time URL the server runs `schedule-only`; `MOCK_REALTIME=true` generates
  deterministic mock delays and cancellations so the app is fully demoable without a key.
- **Clock** — `DEMO_TIME` is dev-only; leave it empty in production.
- **Map / engine / geometry** — style URL, Terrarium template, exaggeration, speed cap, snap
  distance, pre-departure window, and `GEOMETRY_MODE` (`auto`/`shape`/`osm`/`straight`).

### Known unknowns

The SNCB download URLs and GTFS-RT field layout are **not published as stable contracts in this
repo**. They are configuration, not assumptions:

- If the real endpoints differ, change the two URL variables; no code changes are needed.
- The GTFS-RT decoder reads standard `tripUpdate.trip.tripId` and `stopTimeUpdate` fields
  (protobuf camelCase). A feed with only `vehiclePositions`, or with a non-standard delay field,
  would need an adapter in `server/src/realtime/`.
- `SNCB_DATASET_DATE` can pin the attribution date; otherwise it comes from the feed (`feed_info`
  or the zip name/version).
- No API key is exposed to the browser: the web bundle only calls same-origin `/api` and `/ws`.

## Production

The server serves `web/dist` itself when it exists, so one process and one port are enough.

```bash
npm run build
PORT=3001 GTFS_STATIC_PATH=/data/gtfs.zip MOCK_REALTIME=true node server/dist/index.js
```

Docker:

```bash
docker build -t belgian-train-map .
docker run --rm -p 3001:3001 \
  -e GTFS_STATIC_PATH=fixtures/gtfs.zip \
  -e MOCK_REALTIME=true \
  -e DEMO_TIME=08:15 \
  belgian-train-map
# http://localhost:3001
```

With real data, mount or bake in the feed and set the SNCB variables. `data/` must be writable for
the route cache. The image has a health check on `/api/health`.

Caching: stations 1 h, geometry 24 h, config 60 s, health `no-store`. Security headers are minimal
(`nosniff`, referrer policy). A reverse proxy should add TLS and a CSP if you deploy publicly; the
map pulls tiles from `tiles.openfreemap.org` and `s3.amazonaws.com`.

## Scale and limits

This is a single-process, in-memory design chosen for a public map with a few hundred trains.

- State is one GTFS feed plus derived train views; a full Belgian feed is a few tens of MB in memory.
- WebSocket work is one diff per second, only when something changed, and only to connected clients.
  Per-client backpressure is bounded (a client that stops reading is skipped, then terminated after
  a missed heartbeat), which keeps one slow consumer from growing server memory.
- Geometry is computed lazily and cached per stop pair; cold routing of many pairs is CPU work, so
  pre-building `data/rail-graph.json` and warming it at deploy time is recommended.
- Measured locally with the fixture feed: 50 clients connect in ~0.25 s, snapshot p95 ~220 ms,
  ~0.5 KiB per client for the initial snapshot. Re-run `npm run load-test -- 200 10` against your
  deployment for a realistic number; the result depends on feed size and machine.
- The browser bundle is ~2 MB (~550 KiB gzip), dominated by MapLibre + deck.gl.
- No horizontal scaling: two server instances would each poll the feed and keep their own store.
  Use one instance or add shared state before scaling out.

## Tests

- Unit: GTFS times over 24 h and 2026 DST dates, calendar exceptions, delay propagation
  (`SKIPPED`, `CANCELED`, `NO_DATA`, time-vs-delay, sanity), interpolation/bearing/speed cap,
  midnight/dwell, OSM parsing, graph snapping/shortest path/fallback order.
- Integration: real Fastify server with the fixture feed — REST, WebSocket snapshot and diff.
- E2E: Playwright desktop and mobile — map/style load, live list, search, detail panel, follow,
  projection toggle, mobile sheet/attribution layout.

`npm run check` does not launch a browser; `npm run test:e2e` does.

## Data attribution

The real-time feed is published under CC-BY-4.0. The UI footer shows
`Source: SNCB/NMBS - Open Data - <dataset date>` plus a statement that positions and speeds are
estimated. Map data: OpenFreeMap / OpenMapTiles / OpenStreetMap, shown by MapLibre's attribution
control. Keep both visible if you fork this project.
