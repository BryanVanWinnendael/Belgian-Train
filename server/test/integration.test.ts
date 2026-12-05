import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  TrainDecoder,
  brusselsDate,
  decodeDiff,
  decodeSnapshot,
  type CompactServerMessage,
} from '@belgiantrain/shared';
import { ATTRIBUTION } from '../src/api/routes.js';
import { geometryId } from '../src/geometry/service.js';
import { buildServer } from '../src/index.js';
import { graphFixture, SHORT_IDS } from './helpers.js';

const openServers: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  for (const server of openServers.splice(0)) await server.close();
});

async function start(overrides: NodeJS.ProcessEnv = {}) {
  // Hermetic: a developer's data/ (real geometry cache, rail graph) must not leak in.
  const dataDir = overrides.DATA_DIR ?? mkdtempSync(join(tmpdir(), 'bt-int-'));
  writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture('irail')));
  const built = await buildServer({
    DATA_DIR: dataDir,
    IRAIL_FIXTURE: 'fixtures/irail.json',
    DEMO_TIME: '08:15',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
  await built.app.listen({ port: 0, host: '127.0.0.1' });
  openServers.push(built.app);
  const address = built.app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  // Trip ids carry the service date: IC3033_<yyyymmdd of the demo day>.
  const ic3033 = `IC3033_${brusselsDate(built.clock()).replace(/-/g, '')}`;
  return { ...built, port, ic3033 };
}

function connect(port: number): Promise<{ socket: WebSocket; first: CompactServerMessage }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.once('error', reject);
    socket.once('message', (data) => resolve({ socket, first: JSON.parse(data.toString()) as CompactServerMessage }));
  });
}

describe('server integration', () => {
  it('serves stations and a health snapshot, then streams a WebSocket snapshot', async () => {
    const { app, port, ic3033 } = await start();
    const stations = await app.inject({ method: 'GET', url: '/api/stations' });
    const rows = stations.json() as Array<{ id: string; importance?: number }>;
    expect(rows).toHaveLength(5);
    expect(rows.find((row) => row.id === SHORT_IDS.BRU)?.importance).toBeGreaterThan(0);

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.json()).toMatchObject({
      mode: 'fixture',
      irail: { stations: 5, stale: false, requestsPerSec: 0 },
      ready: true,
    });
    expect(health.json().irail.trips).toBeGreaterThan(0);
    expect(health.headers['server-timing']).toMatch(/app;dur=/);

    const config = (await app.inject({ method: 'GET', url: '/api/config' })).json();
    expect(config.attribution).toBe(ATTRIBUTION);

    const { socket, first } = await connect(port);
    expect(first.type).toBe('snapshot');
    if (first.type !== 'snapshot') throw new Error('expected snapshot');
    const decoded = decodeSnapshot(first);
    expect(decoded.trains.some((train) => train.id === ic3033)).toBe(true);
    expect(decoded.nowMs).toBeGreaterThan(0);
    // The compact train carries its head position so the browser needs no geometry to draw it.
    const ic = decoded.trains.find((train) => train.id === ic3033);
    expect(typeof ic?.lon).toBe('number');
    expect(typeof ic?.lat).toBe('number');
    socket.close();
  });

  it('sends a diff after the engine state changes', async () => {
    const { port, engine, clock, ic3033 } = await start();
    const { socket, first } = await connect(port);
    if (first.type !== 'snapshot') throw new Error('expected snapshot');
    const decoder = new TrainDecoder();
    decodeSnapshot(first, decoder);
    const diff = new Promise<CompactServerMessage>((resolve) => {
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as CompactServerMessage;
        if (message.type === 'diff') resolve(message);
      });
    });
    // Force the engine's comparison state to "no trains"; the next 1 Hz publish
    // sees the real train again and must emit an upsert.
    engine.tick(clock() + 30 * 60_000);
    const message = await Promise.race([
      diff,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no diff received')), 4000)),
    ]);
    expect(message.type).toBe('diff');
    if (message.type === 'diff') {
      const decoded = decodeDiff(message, decoder);
      expect(decoded.upsert.some((train) => train.id === ic3033)).toBe(true);
    }
    socket.close();
  });

  it('survives malformed viewport messages', async () => {
    const { app, port } = await start({ COMPOSITION_ENABLED: 'false' });
    const { socket } = await connect(port);
    for (const raw of ['null', '{"type":"viewport","zoom":20}', '{"type":"viewport","bounds":"x","zoom":20}', '[]']) {
      socket.send(raw);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it('serves station-pair geometry routed on the rail graph', async () => {
    const { app } = await start();
    const url = `/api/geometry/${encodeURIComponent(SHORT_IDS.BRN!)}/${encodeURIComponent(SHORT_IDS.ANT!)}`;
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ id: geometryId(SHORT_IDS.BRN!, SHORT_IDS.ANT!), approximate: false });
    expect(body.points.length).toBeGreaterThan(2);
    expect(body.lengthM).toBeGreaterThan(35_000);

    const unknown = await app.inject({ method: 'GET', url: '/api/geometry/NOPE/ANT' });
    expect(unknown.statusCode).toBe(404);
  });

  it('serves per-trip geometry with cumulative distances', async () => {
    const { app, ic3033 } = await start();
    const response = await app.inject({ method: 'GET', url: `/api/trips/${ic3033}/geometry` });
    expect(response.statusCode).toBe(200);
    const trip = response.json();
    expect(trip).toMatchObject({ tripId: ic3033 });
    expect(trip.points.length).toBeGreaterThan(2);
    expect(trip.cumulativeM[0]).toBe(0);
    expect(trip.lengthM).toBeGreaterThan(35_000);
    expect(trip.sections).toHaveLength(2);
    expect(trip.sections[1].startM).toBeGreaterThan(0);

    const missing = await app.inject({ method: 'GET', url: '/api/trips/NOPE/geometry' });
    expect(missing.statusCode).toBe(404);
  });

  it('builds the timetable from iRail fixture responses and reports freshness', async () => {
    const { app, clock, engine, feed } = await start();
    const health = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(health.irail.lastFetchMs).not.toBeNull();
    // Liveboards discover the vehicles; the canceled IC3521 runs later and is still known.
    const vehicles = [...feed.schedule.tripsById.values()].map((trip) => trip.vehicle);
    expect(vehicles).toEqual(expect.arrayContaining(['IC3033', 'IC3035', 'IC3521', 'S103', 'L5080']));
    const tick = engine.tick(clock());
    expect(tick.trains.length).toBeGreaterThan(0);
    expect(tick.trains.every((train) => typeof train.delaySec === 'number')).toBe(true);
  });

  it('serves train detail by trip id and windows the stop list on request', async () => {
    const { app, engine, clock, ic3033 } = await start();
    const serviceDate = engine.tick(clock()).trains.find((train) => train.id === ic3033)?.serviceDate;
    expect(serviceDate).toBeTruthy();

    const full = await app.inject({ method: 'GET', url: `/api/trains/${ic3033}` });
    expect(full.statusCode).toBe(200);
    expect(full.json()).toMatchObject({ id: ic3033, serviceDate });
    expect(full.headers['etag']).toContain(ic3033);

    const windowed = (await app.inject({ method: 'GET', url: `/api/trains/${ic3033}?window=1` })).json();
    expect(typeof windowed.stopOffset).toBe('number');
    expect(windowed.stops.length + windowed.stopOffset).toBe(full.json().stops.length);

    const missing = await app.inject({ method: 'GET', url: '/api/trains/IC3033_19990101' });
    expect(missing.statusCode).toBe(404);
  });

  it('serves PMTiles byte ranges with 206, 416 and conditional 304', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'belgiantrain-pmtiles-'));
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
    writeFileSync(join(dataDir, 'rail-lines.pmtiles'), bytes);
    const { app } = await start({ DATA_DIR: dataDir });

    // Browsers always send Accept-Encoding; a compressed range would break PMTiles offsets.
    const partial = await app.inject({
      method: 'GET',
      url: '/api/rail-lines.pmtiles',
      headers: { range: 'bytes=10-19', 'accept-encoding': 'br, gzip' },
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-encoding']).toBeUndefined();
    expect(partial.headers['content-range']).toBe('bytes 10-19/1000');
    expect(partial.rawPayload.equals(bytes.subarray(10, 20))).toBe(true);

    const suffix = await app.inject({ method: 'GET', url: '/api/rail-lines.pmtiles', headers: { range: 'bytes=-5' } });
    expect(suffix.headers['content-range']).toBe('bytes 995-999/1000');

    const invalid = await app.inject({ method: 'GET', url: '/api/rail-lines.pmtiles', headers: { range: 'bytes=5000-' } });
    expect(invalid.statusCode).toBe(416);
    expect(invalid.headers['content-range']).toBe('bytes */1000');

    const whole = await app.inject({ method: 'GET', url: '/api/rail-lines.pmtiles' });
    expect(whole.statusCode).toBe(200);
    expect(whole.rawPayload.length).toBe(1000);
    const cached = await app.inject({
      method: 'GET',
      url: '/api/rail-lines.pmtiles',
      headers: { 'if-none-match': String(whole.headers['etag']) },
    });
    expect(cached.statusCode).toBe(304);

    const missing = await app.inject({ method: 'GET', url: '/api/buildings.pmtiles' });
    expect(missing.statusCode).toBe(404);
  });

  it('compresses JSON responses above 1 KB', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'belgiantrain-compress-'));
    const geojson = JSON.stringify({
      type: 'FeatureCollection',
      features: Array.from({ length: 50 }, (_, i) => ({ type: 'Feature', properties: { i }, geometry: null })),
    });
    writeFileSync(join(dataDir, 'rail-lines.geojson'), geojson);
    const { app } = await start({ DATA_DIR: dataDir });
    const response = await app.inject({ method: 'GET', url: '/api/rail-lines', headers: { 'accept-encoding': 'gzip' } });
    expect(response.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(response.rawPayload).toString()).toBe(geojson);
  });
});
