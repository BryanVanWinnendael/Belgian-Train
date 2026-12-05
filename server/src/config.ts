import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import { TIME_ZONE } from '@belgiantrain/shared';
import { IRAIL_MAX_RPS } from './irail/limiter.js';

export interface Config {
  /** Offline iRail-format fixture (tests, e2e, demos); empty = live api.irail.be. */
  iRailFixture: string;
  maxSnapDistanceM: number;
  maxSpeedKmh: number;
  preDepartureMinutes: number;
  demoTime: string | null;
  /** auto = OSM rail graph → straight; straight forces straight lines (debug/screenshots). */
  geometryMode: 'auto' | 'straight';
  port: number;
  logLevel: string;
  /** Generated style files (light/dark) served from web/public/style. */
  mapStyleLight: string;
  mapStyleDark: string;
  terrainEnabled: boolean;
  terrainTilesUrl: string;
  terrainExaggeration: number;
  railLinesUrl: string;
  buildingTilesUrl: string;
  openRailwayMapStyle: string;
  openRailwayMapTileSize: number;
  dataDir: string;
  /** mercator (default) or globe. Globe support in deck.gl is experimental. */
  projection: 'mercator' | 'globe';
  startPitch: number;
  allowFlat: boolean;
  /** Only used when ALLOW_FLAT=false, which removes the 2D/3D toggle. */
  minPitch: number;
  /** Allowed map area as [west, south, east, north]. */
  mapBounds: [number, number, number, number];
  outsideMode: 'fade' | 'hide' | 'none';

  // Train rendering.
  carLodMinPx: number;
  carWidthM: number;
  carHeightM: number;
  maxCarTrains: number;
  defaultUnitLengthM: number;

  // iRail. One request budget for the timetable feed and compositions together.
  compositionEnabled: boolean;
  compositionBackground: boolean;
  compositionFetchMinZoom: number;
  /** Requests per second, capped at iRail's documented 3. Higher = fresher delays. */
  iRailMaxRps: number;
  iRailUserAgent: string;
  iRailBaseUrl: string;
  compositionTtlBeforeMin: number;
  compositionTtlRunningMin: number;
  compositionNegativeTtlMin: number;
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) ? parsed : fallback;
}

function geometryMode(value: string | undefined): Config['geometryMode'] {
  return value === 'straight' ? value : 'auto';
}

function projection(value: string | undefined): Config['projection'] {
  return value === 'globe' ? 'globe' : 'mercator';
}

function bounds(value: string | undefined): Config['mapBounds'] {
  const parts = (value ?? '').split(',').map(Number);
  if (parts.length === 4 && parts.every(Number.isFinite)) {
    return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
  }
  return [2.2, 49.2, 7.6, 53.8];
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value === 'true' || value === '1';
}

function outsideMode(value: string | undefined): Config['outsideMode'] {
  return value === 'hide' || value === 'none' ? value : 'fade';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // npm runs workspace scripts from the package directory, so config paths are repo-root relative.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dataDir = resolve(root, env.DATA_DIR ?? 'data');
  mkdirSync(dataDir, { recursive: true });
  const fixture = env.IRAIL_FIXTURE ?? '';
  return {
    iRailFixture: fixture ? resolve(root, fixture) : '',
    maxSnapDistanceM: num(env.MAX_SNAP_DISTANCE_M, 300),
    maxSpeedKmh: num(env.MAX_SPEED_KMH, 200),
    preDepartureMinutes: num(env.PRE_DEPARTURE_MINUTES, 0),
    demoTime: env.DEMO_TIME || null,
    geometryMode: geometryMode(env.GEOMETRY_MODE),
    port: num(env.PORT, 3001),
    logLevel: env.LOG_LEVEL ?? 'info',
    mapStyleLight: env.MAP_STYLE_LIGHT ?? '/style/belgian.light.json',
    mapStyleDark: env.MAP_STYLE_DARK ?? '/style/belgian.dark.json',
    terrainEnabled: bool(env.TERRAIN, false),
    terrainTilesUrl:
      env.TERRAIN_TILES_URL ?? 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
    terrainExaggeration: num(env.TERRAIN_EXAGGERATION, 1.2),
    railLinesUrl: env.RAIL_LINES_URL ?? '/api/rail-lines.pmtiles',
    buildingTilesUrl: env.BUILDING_TILES_URL ?? '/api/buildings.pmtiles',
    openRailwayMapStyle: env.OPENRAILWAYMAP_STYLE ?? '',
    openRailwayMapTileSize: num(env.OPENRAILWAYMAP_TILE_SIZE, 256),
    dataDir,
    projection: projection(env.PROJECTION),
    startPitch: num(env.START_PITCH, 0),
    allowFlat: bool(env.ALLOW_FLAT, true),
    minPitch: num(env.MIN_PITCH, 30),
    mapBounds: bounds(env.MAP_BOUNDS),
    outsideMode: outsideMode(env.OUTSIDE_MODE),
    carLodMinPx: num(env.CAR_LOD_MIN_PX, 28),
    carWidthM: num(env.CAR_WIDTH_M, 2.9),
    carHeightM: num(env.CAR_HEIGHT_M, 4),
    maxCarTrains: num(env.MAX_CAR_TRAINS, 400),
    defaultUnitLengthM: num(env.DEFAULT_UNIT_LENGTH_M, 26),
    compositionEnabled: bool(env.COMPOSITION_ENABLED, true),
    compositionBackground: bool(env.COMPOSITION_BACKGROUND, false),
    compositionFetchMinZoom: num(env.COMPOSITION_FETCH_MIN_ZOOM, 12),
    iRailMaxRps: Math.min(IRAIL_MAX_RPS, Math.max(0.1, num(env.IRAIL_MAX_RPS, 2))),
    iRailUserAgent: env.IRAIL_USER_AGENT ?? 'belgiantrain/0.1 (https://example.invalid; contact@example.invalid)',
    iRailBaseUrl: env.IRAIL_BASE_URL ?? 'https://api.irail.be',
    compositionTtlBeforeMin: num(env.COMPOSITION_TTL_BEFORE_MIN, 30),
    compositionTtlRunningMin: num(env.COMPOSITION_TTL_RUNNING_MIN, 120),
    compositionNegativeTtlMin: num(env.COMPOSITION_NEGATIVE_TTL_MIN, 20),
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
