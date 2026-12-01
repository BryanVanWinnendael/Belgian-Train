# Live 3D map of Belgian trains (SNCB/NMBS)

Shows running SNCB/NMBS trains on an interactive 3D map. Positions and speeds are **estimated**
from the timetable plus GTFS-Realtime delays — there is no train GPS feed.

> **Licence check required before publishing:** SNCB's GTFS and GTFS-RT data are free but require a
> signed licence agreement. The owner must read and accept the current licence terms on
> [belgiantrain.be](https://www.belgiantrain.be) before making this site public. The API key must
> stay on the backend; never put it in the browser bundle or commit it.

## Status

Milestone 6 — search, category/delay filters, a per-train detail panel with predicted stop times,
camera follow, and a mobile bottom-sheet layout. See `DECISIONS.md` for the reasoning behind
non-obvious choices.

## Quick start

```bash
npm install
npm run fixtures
npm run check
npm run dev
```

`npm run check` runs type-check, lint and unit tests.

## Rail geometry (optional but recommended)

Without a rail graph the server still works: it cuts trips from shapes.txt and falls back to
straight lines (flagged approximate in the UI). To route trips that have no shape, build the graph
from an OpenStreetMap extract:

```bash
# fixture extract, enough for the demo feed
npm run rail-graph -- fixtures/rail.osm data/rail-graph.json

# real Belgium extract (Overpass JSON or OSM XML)
npm run rail-graph -- --in belgium.osm --out data/rail-graph.json
# or fetch the Belgium bbox from Overpass
npm run rail-graph -- --url https://overpass-api.de/api/interpreter --out data/rail-graph.json
```

PBF is not read in-process; convert it first with
`osmium cat belgium.osm.pbf -o belgium.osm`. The graph is written to `data/rail-graph.json` and is
gitignored. Routes are computed lazily per stop pair and cached in `data/rail-routes.json`.

## Map

The map uses [OpenFreeMap](https://openfreemap.org) Liberty tiles, a Terrarium DEM for 3D terrain,
and MapLibre's sky and building layers. Trains and trails are drawn with deck.gl interleaved into
MapLibre's WebGL context. Globe is the default projection; the button toggles to Mercator.

The fixture feed only covers a few minutes of the morning. To see moving trains during development,
anchor the clock near a departure:

```bash
# server/.env or the shell before `npm run dev`
DEMO_TIME=08:15
GTFS_STATIC_PATH=fixtures/gtfs.zip
MOCK_REALTIME=true
```

`DEMO_TIME` sets the Brussels local time at startup and then runs in real time. Train markers are
lifted by the sampled terrain height, and the footer always says that positions are estimated.

## Using the map

- **Search** matches the train label, headsign and the current/next station.
- **Category** chips filter by route type (IC, S, L, P in the fixture feed) and **delay** chips split
  on-time from delayed trains. The selected train stays visible even when a filter hides it.
- Click a train marker or a list row to open the detail panel with the predicted arrival/departure
  per stop and the delay against the timetable.
- **Follow** keeps the camera on the selected train; dragging the map turns follow off.

## Layout

- `shared/` — types, GTFS time conversion, geometry and the position interpolation used on both sides.
- `server/` — Fastify + WebSocket, GTFS ingest, delay propagation, position engine.
- `web/` — Vite app with MapLibre GL JS and deck.gl.
- `fixtures/` — tiny hand-made GTFS feed and generated zip.
- `data/` — downloaded feeds and caches (gitignored).

## Configuration

Copy `.env.example` to `.env`. All settings are documented there. At minimum, set
`GTFS_STATIC_PATH=fixtures/gtfs.zip` and `MOCK_REALTIME=true` to run without SNCB access.

## Data attribution

The real-time feed is published under CC-BY-4.0. The UI footer shows:
`Source: SNCB/NMBS - Open Data - <dataset date>` and states that positions are estimated.
