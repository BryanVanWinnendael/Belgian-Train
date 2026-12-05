import type { FastifyInstance } from 'fastify';
import type { Health } from '@belgiantrain/shared';
import type { Config } from '../config.js';
import type { Engine } from '../engine/engine.js';
import type { GeometryService } from '../geometry/service.js';
import type { IrailFeed } from '../irail/feed.js';
import type { Perf } from '../perf.js';
import { registerPmtiles, registerSmallGeoJson } from './files.js';

export interface RouteDeps {
  config: Config;
  feed: IrailFeed;
  engine: Engine;
  geometry: GeometryService;
  now: () => number;
  perf?: Perf;
}

export const ATTRIBUTION = 'Source: iRail API · SNCB/NMBS';

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { config, feed, engine, geometry, now, perf } = deps;
  const schedule = () => feed.schedule;

  app.get('/api/stations', async (request, reply) => {
    // Vehicles can add stations the list lacked; the count changes the ETag.
    const etag = `W/"stations-${schedule().stations.size}"`;
    reply.header('Cache-Control', 'public, max-age=3600');
    reply.header('ETag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return [...schedule().stations.values()].map((station) => ({
      ...station,
      importance: feed.importanceOf(station.id),
    }));
  });

  app.get('/api/trips/:tripId/geometry', async (request, reply) => {
    const { tripId } = request.params as { tripId: string };
    if (!schedule().tripsById.has(tripId)) return reply.code(404).send({ error: 'Unknown trip' });
    const trip = geometry.trip(tripId);
    if (!trip) return reply.code(404).send({ error: 'No geometry for this trip' });
    const etag = `W/"${tripId}-${Math.round(trip.lengthM)}-${trip.points.length}"`;
    // A diverted train gets a new stop list, so the polyline is not immutable.
    reply.header('Cache-Control', 'public, max-age=300');
    reply.header('ETag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return trip;
  });

  app.get('/api/geometry/:from/:to', async (request, reply) => {
    const { from, to } = request.params as { from: string; to: string };
    if (!schedule().stations.has(from) || !schedule().stations.has(to)) {
      return reply.code(404).send({ error: 'Unknown station' });
    }
    reply.header('Cache-Control', 'public, max-age=86400');
    const result = geometry.get(from, to);
    return {
      id: result.id,
      points: result.points,
      cumulativeM: result.cumulativeM,
      lengthM: result.lengthM,
      approximate: result.approximate,
    };
  });

  app.get('/api/trains/:tripId', async (request, reply) => {
    const { tripId } = request.params as { tripId: string };
    if (!schedule().tripsById.has(tripId)) return reply.code(404).send({ error: 'Unknown trip' });
    const query = request.query as { window?: string };
    const at = now();
    const window = query.window === '1';
    const etag = `W/"${tripId}-${Math.floor(at / 5000)}"`;
    reply.header('Cache-Control', 'private, max-age=5');
    reply.header('ETag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    // Trip ids include the service date, so there is exactly one candidate.
    const detail = engine.detail(tripId, at, { window });
    if (detail) return detail;
    return reply.code(404).send({ error: 'Trip is not currently running' });
  });

  // PMTiles only for the large offline datasets. Range requests keep MapLibre's tile
  // reads small instead of downloading a 14 MB rail or 66 MB building GeoJSON.
  registerPmtiles(app, config, '/api/rail-lines.pmtiles', 'rail-lines.pmtiles');
  registerPmtiles(app, config, '/api/buildings.pmtiles', 'buildings.pmtiles');
  registerPmtiles(app, config, '/api/buildings', 'buildings.pmtiles');
  // Tiny dev fixtures still work; a multi-megabyte GeoJSON request is rejected.
  registerSmallGeoJson(app, config, '/api/rail-lines', 'rail-lines.geojson', 2 * 1024 * 1024);
  registerSmallGeoJson(app, config, '/api/buildings.geojson', 'buildings.geojson', 5 * 1024 * 1024);

  app.get('/api/health', async (_request, reply): Promise<Health> => {
    reply.header('Cache-Control', 'no-store');
    return {
      mode: feed.mode,
      irail: feed.status(),
      activeTrains: engine.activeCount,
      nowMs: now(),
      ready: feed.ready,
      progress: feed.ready ? 'ready' : 'loading stations',
      ...(perf ? { perf: perf.snapshot() } : {}),
    };
  });

  app.get('/api/config', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=60');
    return {
      mode: feed.mode,
      mapStyleLight: config.mapStyleLight,
      mapStyleDark: config.mapStyleDark,
      terrainEnabled: config.terrainEnabled,
      terrainTilesUrl: config.terrainTilesUrl,
      terrainExaggeration: config.terrainExaggeration,
      railLinesUrl: config.railLinesUrl,
      buildingTilesUrl: config.buildingTilesUrl,
      openRailwayMapStyle: config.openRailwayMapStyle,
      openRailwayMapTileSize: config.openRailwayMapTileSize,
      attribution: ATTRIBUTION,
      maxSpeedKmh: config.maxSpeedKmh,
      clockOffsetMs: 0, // the browser derives this from serverNowMs
      wsUrl: '/ws',
      projection: config.projection,
      startPitch: config.startPitch,
      allowFlat: config.allowFlat,
      minPitch: config.minPitch,
      mapBounds: config.mapBounds,
      outsideMode: config.outsideMode,
      carLodMinPx: config.carLodMinPx,
      carWidthM: config.carWidthM,
      carHeightM: config.carHeightM,
      maxCarTrains: config.maxCarTrains,
      compositionEnabled: config.compositionEnabled,
      compositionFetchMinZoom: config.compositionFetchMinZoom,
    };
  });
}
