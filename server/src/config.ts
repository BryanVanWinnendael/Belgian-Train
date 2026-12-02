import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import { TIME_ZONE } from '@belgiantrain/shared';

export interface Config {
  gtfsStaticUrl: string;
  gtfsStaticPath: string;
  rtTripUpdatesUrl: string;
  apiKey: string;
  mockRealtime: boolean;
  rtPollIntervalSec: number;
  maxSnapDistanceM: number;
  maxSpeedKmh: number;
  preDepartureMinutes: number;
  demoTime: string | null;
  /** auto = shapes → OSM → straight; the others force one level (debug/screenshots). */
  geometryMode: 'auto' | 'shape' | 'osm' | 'straight';
  port: number;
  logLevel: string;
  mapStyleUrl: string;
  terrainTilesUrl: string;
  terrainExaggeration: number;
  railLinesUrl: string;
  buildingTilesUrl: string;
  openRailwayMapStyle: string;
  openRailwayMapTileSize: number;
  datasetDate: string | null;
  dataDir: string;
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) ? parsed : fallback;
}

function geometryMode(value: string | undefined): Config['geometryMode'] {
  return value === 'shape' || value === 'osm' || value === 'straight' ? value : 'auto';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // npm runs workspace scripts from the package directory, so config paths are repo-root relative.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dataDir = resolve(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const staticPath = env.GTFS_STATIC_PATH ?? '';
  return {
    gtfsStaticUrl: env.SNCB_GTFS_STATIC_URL ?? '',
    gtfsStaticPath: staticPath ? resolve(root, staticPath) : '',
    rtTripUpdatesUrl: env.SNCB_GTFS_RT_TRIP_UPDATES_URL ?? '',
    apiKey: env.SNCB_API_KEY ?? '',
    mockRealtime: env.MOCK_REALTIME === 'true' || env.MOCK_REALTIME === '1',
    rtPollIntervalSec: num(env.RT_POLL_INTERVAL_SEC, 30),
    maxSnapDistanceM: num(env.MAX_SNAP_DISTANCE_M, 300),
    maxSpeedKmh: num(env.MAX_SPEED_KMH, 200),
    preDepartureMinutes: num(env.PRE_DEPARTURE_MINUTES, 0),
    demoTime: env.DEMO_TIME || null,
    geometryMode: geometryMode(env.GEOMETRY_MODE),
    port: num(env.PORT, 3001),
    logLevel: env.LOG_LEVEL ?? 'info',
    mapStyleUrl: env.MAP_STYLE_URL ?? 'https://tiles.openfreemap.org/styles/liberty',
    terrainTilesUrl:
      env.TERRAIN_TILES_URL ?? 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
    terrainExaggeration: num(env.TERRAIN_EXAGGERATION, 1.2),
    railLinesUrl: env.RAIL_LINES_URL ?? '/api/rail-lines',
    buildingTilesUrl: env.BUILDING_TILES_URL ?? '/api/buildings.geojson',
    openRailwayMapStyle: env.OPENRAILWAYMAP_STYLE ?? '',
    openRailwayMapTileSize: num(env.OPENRAILWAYMAP_TILE_SIZE, 256),
    datasetDate: env.SNCB_DATASET_DATE ?? null,
    dataDir,
  };
}

/** Dev-only: shift the clock to DEMO_TIME on the current Brussels date, then run in real time. */
export function createClock(config: Config, wallClock: () => number = Date.now): () => number {
  if (!config.demoTime) return wallClock;
  const now = wallClock();
  const localDate = DateTime.fromMillis(now, { zone: TIME_ZONE }).toISODate() ?? '';
  const target = DateTime.fromISO(`${localDate}T${config.demoTime}:00`, { zone: TIME_ZONE });
  const offset = target.toMillis() - now;
  return () => wallClock() + offset;
}
