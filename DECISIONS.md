# Decisions

Non-obvious choices that still hold, and why. Measurements and budgets are in
[`docs/PERFORMANCE.md`](./docs/PERFORMANCE.md). The app started on GTFS / GTFS-RT, moved to iRail
(see git history before `bb898b6`), and is back on the NMBS GTFS feed for trains since December 2026.

## Project

- **Monorepo with npm workspaces** (`shared/`, `web/`) plus a Go server in `server/`. The
  offline data scripts import the TypeScript iRail and geometry code in `scripts/lib/`.
- **The server is Go** (was Node/Fastify until December 2026). Same HTTP and WebSocket API, so the
  web app did not change; resident memory dropped from ~130 MB to ~40 MB on the fixture (~60 MB live), which matters on a small
  arm64 host. One global mutex stands in for Node's single thread; HTTP calls to iRail run outside
  it. Go has no event loop, so `perf.eventLoop` p99/max in `/api/health` stay 0.
- **iRail and geometry logic exists twice**: Go in `server/` for runtime, TypeScript in
  `scripts/lib/` for the offline data tools (rail graph build, geometry precompute, PMTiles). Both
  use the same `data/` files (`geometry.bin`, `irail-*.json`), so a format change must
  land in both. The protocol types and `positionAt` are likewise mirrored from `shared/`.
- **In-memory typed structures, no database.** A few thousand trips fit in a few MB; one process
  owns the state.
- **No `any`**: strict TypeScript, `noUncheckedIndexedAccess`, and an ESLint rule enforcing it.
- **Dev clock anchor (`DEMO_TIME`).** The offline fixture only covers a few minutes of the day, so the
  server can anchor its clock at a Brussels local time on startup and run in real time from there.
  Dev-only; never used for live data.

## Train data

- **NMBS GTFS + GTFS-RT for trains, iRail for the rest** (December 2026, replacing the iRail
  liveboard/vehicle scheduler). The open NMBS feed needs no key; one ~8 MB zip and one ~1 MB poll
  replace thousands of iRail requests, and the whole network shows at once. The feed runs inside the Go
  server, not as a separate process, to stay light on a small VPS.
- **Polling follows viewers.** Trip updates are polled every 30 s while a WebSocket client is
  connected and every 5 min otherwise, with `If-None-Match`. The zip is re-downloaded after 20 h and
  parsed once per Brussels day; only trips from 30 min ago to +3 h are kept as `Trip`s.
- **Stations stay on iRail ids.** GTFS stop `gs:nmbssncb:S8814001` / `8814001_10` maps to
  `BE.NMBS.008814001`, so the rail graph, geometry cache and web app did not change. Names come from
  the iRail list (GTFS names are abbreviated); stops it lacks use GTFS `stop_name`.
- **Trip id is `<cat><number>_<yyyymmdd>`** (e.g. `IC3033_20260616`), category from
  `route_short_name`. Route types 3 and 700–799 (buses) are skipped. Platform `TE BEPAL` counts as unknown.
- **RT rules:** a stop without an update or with NO_DATA keeps the previous delay; SKIPPED marks the
  stop skipped; trip CANCELED or all stops skipped cancels the trip; an RT `stopId` on another
  platform sets `platformChanged`. ADDED trips missing from the static data are dropped (a handful).
- **Occupancy, disturbances and compositions stay on iRail** (GTFS has no occupancy; its alerts carry
  the same text iRail already parses). Occupancy is fetched from `/v1/vehicle` only when a train detail
  is opened, cached 5 min (1 min after an error).
- **One token bucket for all iRail calls** (`TokenBucket` in `server/irail.go`), shared by stations,
  occupancy and the composition fetcher. `IRAIL_MAX_RPS` defaults to 2 and is clamped to 0.1–3 (iRail documents
  3 req/s per IP plus 5 burst); capacity is `min(5, ceil(rate × 2))`. A 429 blocks the bucket for
  `Retry-After`.
- **Times** are seconds relative to the service-day base (`serviceDateBase`, memoized), so a train
  past 24:00 and DST days work without special cases.
- **Predictions come straight from the reported delays**: `pred = sched + delay`, departure never
  before arrival.
- **Persistence in live mode only.** `data/irail-stations.json` (7 days) and the GTFS zip survive a
  restart; trips are rebuilt from them. Fixture mode never writes them, so tests stay hermetic.
- **The offline fixture still speaks the iRail API** (`fixtures/irail.json` + the fixture transport in
  `server/irail.go`): fixture mode loads each fixture vehicle through `/v1/vehicle` instead of GTFS.
  The GTFS parsing and RT rules are covered by an in-memory zip in `server/server_test.go`.
- **Health reports feed freshness** (`Health.feed`: stations, trips, age of the trip updates, last
  fetch, poll interval, errors; stale after 180 s + one poll interval). The pill shows `data Ns old`,
  `live data stale` or `offline fixture`. Attribution: `Source: NMBS-SNCB – Open Data – <feed_version> (CC BY 4.0; positions
  estimated by this app) · iRail API`: the Belgian Mobility terms' format (§4) with the date from the
  zip's `feed_info.txt`, plus the licence link and change note CC BY 4.0 asks for.
- **GTFS needs a Belgian Mobility Standard key in production.** Anonymous access allows 100
  requests/day; polling uses up to ~2,900. Standard (free, 12,000/day, 500/min) sends the key as
  `bmc-partner-key` to the developer portal's gateway (`api-management-opendata-production`), the
  host the portal lists for its APIs; the FAQ's `api.belgianmobility.io` rejects these keys. The header is only added for that host, so a
  redirect cannot leak it.

## Server

- **The production server also serves the built SPA.** One process and one port; unknown non-API
  GETs fall back to `index.html`. In development Vite serves the bundle and proxies `/api` and `/ws`.
- **`.env` is loaded by the server CLI only** (`main`, not `buildApp`), so tests
  pass explicit environments and never read a developer's local `.env`.
- **Tick prefilter.** The engine skips trips whose first departure or last arrival is outside a window
  (`MAX_DELAY_SEC` 6 h late, `MAX_EARLY_SEC` 1 h early); the train count is identical without it.
- **New WebSocket clients get a non-mutating snapshot.** `Engine.snapshot()` computes views without
  touching the diff baseline, so a connecting client cannot swallow the next broadcast. Diffs run on
  their own one-second timer.
- **Compact WebSocket protocol.** One growable string dictionary plus numeric arrays instead of JSON
  objects per train. Positions are left out of the diff key and every diff carries `positions`, so an
  unchanged train costs a few numbers per tick. lon/lat are rounded to 5 decimals and bearing/metres to
  integers, because doubles gzip badly.
- **WebSocket hardening.**
  - Ping/pong terminates half-open connections after a missed heartbeat.
  - A client whose send queue (8 messages) is full is skipped for that tick and gets a snapshot
    next, because it also missed dictionary entries.
  - Inbound payloads are capped at 4 KiB; viewport messages are validated and throttled to 1/s.
  - The dictionary is rebuilt past 50,000 entries and every client is resynced.
  - The snapshot is built and gzip-measured once per tick and shared by reconnecting sockets; clients
    reconnect after 1–5 s with jitter.
- **Compression.** gzip (fastest level, threshold 1 KB) for JSON; static assets use the precompressed
  `.br`/`.gz` files from the web build; PMTiles range responses stay raw.
- **Large GeoJSON is served as PMTiles.** `scripts/pmtiles.ts` builds PMTiles v3 in Node with
  geojson-vt + vt-pbf (no tippecanoe), keeping only the properties the style reads. The raw GeoJSON
  endpoints refuse files over 2 MB / 5 MB.
- **CI publishes a code-only image to GHCR.** The `docker` job runs after `check` on pushes to
  `release/<version>` branches only (`<version>`, `latest`, `sha-<short>`, plus a `v<version>` git tag),
  logging in with `GITHUB_TOKEN`. Generated data
  (`rail-graph.json`, PMTiles, geometry cache) is too large and machine-built to bake in, so it lives
  in a mounted `data/` volume; `config/` ships in the image. Multi-arch (amd64 + arm64): both build
  stages run on `$BUILDPLATFORM` (Node builds the web bundle, Go cross-compiles a static
  `CGO_ENABLED=0` binary), so only the tiny Alpine runtime stage runs under QEMU.
- **Memory is tuned for an idle public map.** Live data is ~30 MB; Go's default `GOGC=100` let the
  heap grow to ~60 MB between collections. The server sets `GOGC=25` unless the env sets it (GC runs
  take well under 1 ms). The rail graph is loaded lazily, freed after 10 minutes without a routing
  request and reloaded on demand, since almost every segment comes from `geometry.bin`. With no
  WebSocket clients the 1 s diff tick and the composition background fill are skipped; the iRail
  feed keeps running so the first visitor sees current trains instead of a cold start.

## Rail geometry

- **OSM rail graph → straight line.** iRail has no shapes. The straight fallback is always marked
  `approximate`, and the UI says so instead of pretending a straight line is a track.
  `GEOMETRY_MODE=straight` forces it for screenshots and debugging (default `auto`).
- **The graph is undirected and deduplicated by coordinate** (6-decimal key merges the shared
  endpoints of adjacent OSM ways). Only `railway=rail` is routable: metro, tram and light rail run
  under or beside Brussels stations, and snapping to them sent trains along the wrong line. Those,
  plus yards, sidings, spurs and disused lines, are still drawn in the rail layer. Dijkstra uses a
  binary heap.
- **Near-miss gaps are bridged at build time** (`bridgeGaps`): OSM tracks that meet without sharing a
  node left Oostende, Brussel-West and Charleroi-Ouest as islands. A track end is linked to the
  nearest node of a *different* component within 50 m, so one network never gets fake crossovers.
- **Stations snap to the nearest graph node within `MAX_SNAP_DISTANCE_M`** (default 300 m); beyond
  that the pair falls back to a straight line. Routing then starts and ends on any node within 30 m
  of the snapped node (multi-source/multi-target Dijkstra), so a station snapped to the far track of
  a double-track line doesn't detour to the next crossover and back (Simonis→Brussel-West was 5.2 km,
  now 1.7 km).
- **The graph covers Belgium only** (Overpass bbox `49.4,2.5,51.6,6.5`). Sections abroad (Paris,
  the Netherlands, Köln/Aachen, Lille, northern Luxembourg) are still straight and marked
  approximate.
- **Segments are keyed by station pair** (`geometryId(from, to)`), one rail alignment per pair.
  Routed pairs persist in `data/cache/geometry.bin`, which only grows because station ids are stable.
  New trips are routed (`warmTrip`) before they are published, so Dijkstra never runs on the tick.
- **The real Belgium graph is a build artifact, not source.** `data/` is gitignored, so a deploy must
  build or mount it. Built from Overpass JSON (or a Geofabrik PBF via `scripts/osm-pbf-to-rail-json.py`;
  PBF is not parsed in-process, which avoids a native dependency): ~24k routable ways, ~263k nodes,
  one connected component holding every snapped station.
- **The level is observable.** Startup logs graph presence (loudly when missing or the tiny fixture);
  each new segment logs its level, points, length and totals; failed snaps log the station and the
  nearest-node distance; disconnected pairs log both component sizes. `scripts/geometry-debug.ts`
  prints the same for any pair and can export GeoJSON.
- **Before/after evidence**: `docs/screenshots/geometry-before.jpg` (forced straight line) and
  `geometry-after.jpg` (OSM path through Mechelen). Brussels–Antwerp is 2 points/42.8 km/approximate
  versus 983 points/47.5 km/exact.

## Map

- **deck.gl is interleaved with MapLibre** (`MapLibreOverlay` shares the WebGL2 context), so pills,
  cars and the route get correct depth and the camera stays in sync.
- **Vite: `optimizeDeps.exclude: ['maplibre-gl']` and `worker: { format: 'es' }`.** MapLibre v6
  resolves its worker from `import.meta.url`; pre-bundling breaks that path. In production builds
  `map.ts` imports the worker with `?url` and calls `setWorkerUrl`, because Vite cannot follow it.
- **Flat by default.** `START_PITCH=0` with a 3D/2D toggle (`ALLOW_FLAT=true`); `ALLOW_FLAT=false`
  removes the toggle and enforces `MIN_PITCH`. `PROJECTION=mercator|globe` is config, not a UI mode;
  globe is experimental in deck.gl.
- **The terrain source uses `tiles: [...]` with `encoding: 'terrarium'`**: the endpoint is a
  `{z}/{x}/{y}` template, not TileJSON. DEM elevation is sampled at most 4×/s per train.
- **Benelux only.** `MAP_BOUNDS=[2.2,49.2,7.6,53.8]`; the minimum zoom is computed from the viewport
  and recomputed on resize. `OUTSIDE_MODE=fade` draws an inverted Natural Earth mask (committed
  GeoJSON) instead of hiding the basemap. Terrain, OpenRailwayMap and PMTiles sources declare the same
  bounds; GeoJSON data is filtered by bbox. `renderWorldCopies: false` and `atmosphere-blend: 0`.
- **The style is built, not downloaded at runtime.** `liberty.base.json` is committed and
  `build-style.ts` rewrites paint from `palette.light.ts` / `palette.dark.ts`, so the design is
  reviewable in git. `npm run style:build` must be re-run after palette changes.
- **Dark mode swaps the whole style with `setStyle`.** The custom layers, the OpenRailwayMap overlay
  and the label choice are reapplied on `style.load`. The choice is stored in `localStorage`;
  otherwise it follows `prefers-color-scheme`. Dark uses a near-black `#0c0b0a` background; the
  accent is NMBS blue `#006ab3` (a lighter `#2b8fd9` in dark mode for contrast). The toggle shows a
  moon in light mode and a sun in dark mode. Our own 3D building layers take `buildingTop` from the
  active palette.
- **The app owns the rail layer.** Liberty's rail layers (`source-layer` `transportation`, id
  containing "rail") are hidden; the app's own rail lines and the OpenRailwayMap overlay are not
  touched.
- **OpenRailwayMap overlay is off by default**, drawn under the labels when turned on
  (`tiles.openrailwaymap.org/{style}/{z}/{x}/{y}.png`, 256 px, attribution through the source). Its
  public tile server is not meant for heavy production traffic, and the text baked into its tiles
  cannot be hidden.
- **"Street & place names" toggle, off by default,** hides basemap labels except `label_city`, `label_city_capital`
  and `label_country_*`; station labels come from a GeoJSON source and stay.
- **3D buildings follow only the layer toggle.** Their layer `minzoom` (13–14) keeps them off at
  country zoom. The custom height tileset wins; the basemap's extrusions are the fallback.
- **Stations attach on `idle`, not `style.load`.** `isStyleLoaded()` is also false while tiles
  stream in, after `style.load` has already fired, so waiting for `style.load` could wait forever.

## Trains

- **Three LODs, exactly one visible.** Dot below zoom 9.25 (`DOT_MAX_ZOOM`) → band and numbered pill →
  true-scale cars once the projected train length reaches `CAR_LOD_MIN_PX`. They used to cross-fade,
  which drew a dot and a pill (or a pill and cars) for the same train at once.
- **Zoomed-out trains are a band along the track, not just a pill.** At true scale a train is a few
  pixels long there, so the band is stretched to at least `BAND_MIN_PX` (28 px) behind the head, with
  a white front dash for direction; the pill sits above its middle. In 2D, cars are flat bands too;
  3D models only appear when tilted.
- **Train layers are rebuilt only when they would visibly change.** `LiveTrains.frame` skips the
  rebuild until the fastest train (~45 m/s) could have moved half a pixel, at most every 250 ms, or
  the zoom, tilt, rotation or selection changes; filters, toggles and style loads call `redraw()`.
  Cab and ride views rebuild every frame. Panning needs no rebuild because layers are in map
  coordinates and trains a quarter of a screen outside the view are kept. Idle map renders dropped
  from 57–144/s to 8/s zoomed out.
- **Track lookups use binary search** (`segmentIndex` in `shared/src/geo.ts`): trip polylines have
  thousands of points and are queried per train per frame; the linear scan was the top CPU cost.
- **Dots are a MapLibre circle layer, not deck.** deck's ScatterplotLayer drew only ~5 of ~170 dots in
  Helium (Chromium 148, older ANGLE), with the rest pinned to the screen; Zen showed the same. The
  `train-dots` GeoJSON source refreshes at 4 Hz, and `maxzoom: DOT_MAX_ZOOM` hides dots on the same
  frame the deck pills appear.
- **Positions animate locally.** The server sends segment timing (`depMs`/`arrMs`, `s0Meters`/
  `s1Meters`, `tripId`) and the browser runs the shared `positionAt` with a clock offset from
  `serverNowMs`. No per-frame position messages and no drift between server and client.
  `/api/trips/:id/geometry` is cached for 5 minutes with an ETag (a diversion changes the stop
  list); segment geometry `/api/geometry/:from/:to` is cached for a day. Trip geometry is sent
  rounded (`roundedTrip`: 6 decimals ≈ 10 cm, distances to 0.1 m), ~40 % fewer bytes to send and parse.
- **Cars are procedural 3D meshes** (`web/src/trainMesh.ts`): coach, cab car and locomotive, built
  in code with baked vertex shades (windows, roof, underframe) that multiply the line colour. No glTF
  files or loader, so the bundle barely grows; one mesh layer per shape, and a rear cab is
  the front cab turned 180°.
- **Cars use `IndexedMeshLayer`, not plain `SimpleMeshLayer`.** deck layers whose shader reads
  `gl_InstanceID` for picking (SimpleMesh, Scatterplot, Column) draw nothing in Helium (Chromium 148
  ANGLE) and Zen. The subclass feeds an `instanceIndexes` attribute to
  `picking_getPickingColorFromIndex`, as PathLayer does with `rowIndexes`.
- **Car placement is per unit.** Every car is centred behind the head using real unit lengths minus a
  0.4 m gap, following the curved trip polyline; rear cars clamp to the trip start. `MAX_CAR_TRAINS`
  caps the instance count at street zoom.
- **The route draws with `depthCompare: 'always'`**: it lies on the ground and would z-fight terrain.
- **Search and filters run in the browser.** A few hundred trains filter instantly and the WebSocket
  stays the only state channel. The selected train is always drawn, even when filtered out.
- **No train list; search is a popup of stations and trains.** A list of hundreds of rows was hard to
  scan and re-rendered constantly; a number in the query ranks trains first, text ranks stations first.
- **Filters are pills, not switches.** Types (IC, L, P, S, International, Other) plus Delayed, which
  combines with them. A picked type with several lines gets a second row; picked lines only narrow
  their own type, so S1 + IC still shows every IC.
- **Follow is a per-frame `setCenter`**, not a camera animation, and stops on `dragstart`.
- **Cab view is the MapLibre camera, not a separate 3D scene.** The map camera sits at eye height
  just behind the head, pitched ~79° with a 60° FOV (max pitch and zoom are raised while inside and
  restored on exit). The cab interior and dashboard are an HTML/SVG overlay. The train's own cars are
  skipped (`cabId`). deck's MapLibre bridge does not pass the FOV on, so `trains.ts` sets a
  `MapView` with the map's `fovy`; otherwise the cars floated off the track up close.
- **Ride along is scripted camera shots** (above, sides, behind; 12 s each, the last quarter blended
  into the next) around `ridePose`. Its height profile samples the Terrarium DEM at zoom 10 (~100 m
  pixels, 120 points), so even a cross-country trip needs only a handful of tiles.
- **Cab and ride are lazy chunks** (`cab.ts`, `ride.ts`), loaded on first use: they stay out of the
  startup bundle.
- **Mobile uses bottom sheets with map padding**, so the selected train is not centred behind a sheet.
- **The count pill is the only top-level list UI**: search and the filter pills live in its
  dropdown. The disturbances button sits next to it. The right stack is compass, 3D/2D, dark
  mode, layers, locate, fullscreen and zoom.
- **Disturbances are matched to trains by station names, on the server.** iRail's feed has no train
  or station ids, only titles like `Bruges / Brugge - Aalter - Gand-Saint-Pierre / Gent-Sint-Pieters`.
  Names are compared accent-free and as whole words, per `/` half; planned works need two route
  stations in the title, unplanned disruptions one. It runs server-side because the browser often
  only has a window of the stops. Disturbance text is rendered with `textContent` only.
- **Click path.** The core panel renders from the in-memory train; trip geometry is requested at
  click time and the detail request carries `serviceDate`. The detail refresh always refetches; the
  cache only paints the first frame. Failed geometry fetches back off (60 s after a 404, 5 s
  otherwise).

## Compositions

- **Requests are global, polite and optional.** They share the token bucket; each train is keyed by
  `(mapped id, service date)`. Only viewports at `COMPOSITION_FETCH_MIN_ZOOM` are prioritised,
  in-flight requests are deduped, and `COMPOSITION_ENABLED=false` is the kill switch. Multi-segment
  responses are parsed but the first segment is drawn; the count is surfaced.
- **Unit lengths and shapes come from the material type.** iRail often sends `lengthInMeter: "0"`,
  which made real trains 0 m long and never drawn as cars; zero or missing lengths now use a typical
  length per family (HLE 19 m, M6 26.8 m, AM08 27.1 m, …, else the default). `unitKinds` marks
  locomotives (`HL*`), cabs at both ends of each multiple-unit set and coaches. iRail lists a set's
  cars as `a,b,c` or `c,b,a`, so a set (AM/AR/MR) is a run whose letters step by one in a single
  direction. Hauled control cars (`X` in the sub type) point their nose at the neighbour that ends
  the rake, so two M7 rakes coupled cab-to-cab get facing noses. Cached entries without kinds are
  dropped on restore.
- **Fallback is a documented guess.** `config/composition-defaults.json` is placeholder data, labelled
  `estimated` in the UI; `scripts/composition-stats.ts` replaces the guesses with observed medians.
- **Train ids are mapped, not assumed.** `IC 3033` → `IC3033`, with `BE.NMBS.` stripped (unit-tested).
  If iRail uses a different id, the fallback composition still draws.

## Building heights

- **Hybrid offline pipeline.** Overture Maps (release 2026-11-18.0) via
  `scripts/extract-overture-buildings.py` is the quick win, with `height_src` = measured or estimated
  (floors × 3 m or an 8 m default). Flanders GRB 3D, Wallonia and Brussels are documented local-file
  pipelines because their downloads require registration.
- **`scripts/normalize-buildings.py`** accepts any CRS (EPSG:31370 for GRB), a roof height field and an
  optional ground field, and subtracts ground from roof (tested). Wallonia prefers a ready 3D product,
  otherwise LiDAR surface minus terrain at a configurable percentile. Brussels falls back to
  Overture/OSM if no free height product is found.
- **Merge deduplicates by centroid-in-polygon with priority** (grb3d → lidar → urbis → overture → osm
  → estimated) using an STRtree. `scripts/qa-buildings.py` spot-checks 20 landmarks and the merge
  writes a QA report (counts per source, height histogram, <2 m / >300 m flags).
- **The app renders PMTiles or GeoJSON**: `addBuildingLayer` uses the `pmtiles` protocol when the URL
  ends in `.pmtiles`.

## Web bundle

- **Vendor chunks.** `maplibre` (with pmtiles) and `deck` (deck.gl/luma.gl/loaders.gl/math.gl) are
  separate; deck is reached only through the dynamic trains import, started at the top of `boot()`
  so it overlaps the config request. Vite's preload helper gets its own chunk, otherwise Rollup
  hoists it into `deck` and the entry statically imports all of deck.gl.
- **Boot race fix.** The trains chunk can arrive after `style.load`/`load`, so those events are
  recorded right after `createMap` and replayed once the modules are in.
- **Initial JS** = entry + modulepreloads + the MapLibre worker; `check:size` enforces the budget.
- **Known one-time cost**: ~1 s shader link on first deck.gl init; see `docs/PERFORMANCE.md`.

## Known issues

- **`npm audit --omit=dev` reports high/moderate findings, all transitive through deck.gl**
  (`@loaders.gl/compression`, `texture-compressor`), in code paths for compressed/texture assets the
  app never loads. Fixing them needs a breaking deck.gl upgrade; re-run `npm audit` before a public
  release.
