# Live 3D map of Belgian trains (SNCB/NMBS)

Shows running SNCB/NMBS trains on an interactive 3D map. Positions and speeds are **estimated**
from the timetable plus GTFS-Realtime delays — there is no train GPS feed.

> **Licence check required before publishing:** SNCB's GTFS and GTFS-RT data are free but require a
> signed licence agreement. The owner must read and accept the current licence terms on
> [belgiantrain.be](https://www.belgiantrain.be) before making this site public. The API key must
> stay on the backend; never put it in the browser bundle or commit it.

## Status

Milestone 4 — rail-following geometry. Trip segments use shapes.txt when available, otherwise a
lazily computed OSM rail route, and only then a straight line flagged as approximate. See
`DECISIONS.md` for the reasoning behind non-obvious choices.

## Quick start (milestone 1)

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
