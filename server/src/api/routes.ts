import type { FastifyInstance } from 'fastify';
import { relevantServiceDates, type FeedMode, type Health } from '@belgiantrain/shared';
import { serviceActiveOn } from '../gtfs/parse.js';
import type { Config } from '../config.js';
import type { Engine } from '../engine/engine.js';
import type { GeometryService } from '../geometry/service.js';
import type { ScheduleStore } from '../gtfs/store.js';

export interface RouteDeps {
  config: Config;
  store: ScheduleStore;
  engine: Engine;
  geometry: GeometryService;
  mode: () => FeedMode;
  now: () => number;
  realtimeStatus: () => { lastFetchMs: number | null; ageSec: number | null; stale: boolean; unmatched: number };
}

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { config, store, engine, geometry, mode, now, realtimeStatus } = deps;

  app.get('/api/stations', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=3600');
    return [...store.schedule.stations.values()];
  });

  app.get('/api/geometry/:from/:to', async (request, reply) => {
    const { from, to } = request.params as { from: string; to: string };
    if (!store.schedule.stations.has(from) || !store.schedule.stations.has(to)) {
      return reply.code(404).send({ error: 'Unknown station' });
    }
    const query = request.query as { shapeId?: string; fromDist?: string; toDist?: string };
    const shapeId = query.shapeId || null;
    const fromDist = query.fromDist ? Number(query.fromDist) : null;
    const toDist = query.toDist ? Number(query.toDist) : null;
    reply.header('Cache-Control', 'public, max-age=86400');
    const result = geometry.get(from, to, shapeId, fromDist, toDist);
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
    const trip = store.schedule.tripsById.get(tripId);
    if (!trip) return reply.code(404).send({ error: 'Unknown trip' });
    const schedule = store.schedule;
    // Try today first, then yesterday: a trip past 24:00 belongs to the previous service date.
    for (const date of [...relevantServiceDates(now())].reverse()) {
      if (!serviceActiveOn(schedule, trip.serviceId, date)) continue;
      const detail = engine.detail(tripId, date, now());
      if (detail) return detail;
    }
    return reply.code(404).send({ error: 'Trip is not currently running' });
  });

  // Serve an offline-generated GeoJSON/PMTiles file from data/ if present.
  const serveDataFile = (urlPath: string, fileName: string, contentType: string) => {
    app.get(urlPath, async (_request, reply) => {
      const { readFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      try {
        const buffer = await readFile(join(config.dataDir, fileName));
        reply.header('Content-Type', contentType);
        reply.header('Cache-Control', 'public, max-age=86400');
        return reply.send(buffer);
      } catch {
        return reply.code(404).send({ error: 'Not generated yet' });
      }
    });
  };
  serveDataFile('/api/rail-lines', 'rail-lines.geojson', 'application/geo+json');
  serveDataFile('/api/buildings', 'buildings.pmtiles', 'application/x-pmtiles');
  serveDataFile('/api/buildings.geojson', 'buildings.geojson', 'application/geo+json');

  app.get('/api/health', async (_request, reply): Promise<Health> => {
    reply.header('Cache-Control', 'no-store');
    const staticState = store.status;
    return {
      mode: mode(),
      staticFeed: {
        source: staticState.source,
        version: staticState.version,
        date: config.datasetDate ?? staticState.datasetDate,
        loadedAtMs: staticState.loadedAtMs,
      },
      realtime: realtimeStatus(),
      activeTrains: engine.activeCount,
      nowMs: now(),
    };
  });

  app.get('/api/config', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=60');
    return {
      mode: mode(),
      mapStyleUrl: config.mapStyleUrl,
      terrainTilesUrl: config.terrainTilesUrl,
      terrainExaggeration: config.terrainExaggeration,
      railLinesUrl: config.railLinesUrl,
      buildingTilesUrl: config.buildingTilesUrl,
      openRailwayMapStyle: config.openRailwayMapStyle,
      openRailwayMapTileSize: config.openRailwayMapTileSize,
      attribution: `Source: SNCB/NMBS - Open Data - ${config.datasetDate ?? store.status.datasetDate ?? 'unknown'}`,
      maxSpeedKmh: config.maxSpeedKmh,
      clockOffsetMs: 0, // the browser derives this from serverNowMs
      wsUrl: '/ws',
    };
  });
}
