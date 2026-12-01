# Live 3D map of Belgian trains (SNCB/NMBS)

Shows running SNCB/NMBS trains on an interactive 3D map. Positions and speeds are **estimated**
from the timetable plus GTFS-Realtime delays — there is no train GPS feed.

> **Licence check required before publishing:** SNCB's GTFS and GTFS-RT data are free but require a
> signed licence agreement. The owner must read and accept the current licence terms on
> [belgiantrain.be](https://www.belgiantrain.be) before making this site public. The API key must
> stay on the backend; never put it in the browser bundle or commit it.

## Status

Milestone 3 — realtime delays (GTFS-RT protobuf + mock mode), propagation rules, cancellations,
health/staleness, and a 2D debug view that colours trains by delay. See `DECISIONS.md` for the
reasoning behind non-obvious choices.

## Quick start (milestone 1)

```bash
npm install
npm run fixtures
npm run check
npm run dev
```

`npm run check` runs type-check, lint and unit tests.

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
