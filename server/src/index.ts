import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { constants as zlibConstants } from 'node:zlib';
import Fastify from 'fastify';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import { registerRoutes } from './api/routes.js';
import { TrainSocket } from './api/ws.js';
import { CompositionService } from './composition/service.js';
import { createClock, loadConfig } from './config.js';
import { Engine } from './engine/engine.js';
import { GeometryService } from './geometry/service.js';
import { IrailClient } from './irail/client.js';
import { IrailFeed } from './irail/feed.js';
import { fixtureFetch, loadFixture } from './irail/fixture.js';
import { Perf } from './perf.js';

export async function buildServer(env: NodeJS.ProcessEnv = process.env) {
  const bootStart = performance.now();
  const perf = new Perf();
  const config = loadConfig(env);
  perf.phase('config', performance.now() - bootStart);
  const clock = createClock(config);
  const app = Fastify({ logger: { level: config.logLevel } });
  const requestStart = new WeakMap<object, number>();
  app.addHook('onRequest', async (request) => {
    requestStart.set(request, performance.now());
  });
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    const started = requestStart.get(request);
    if (started !== undefined && request.url.startsWith('/api/')) {
      const ms = performance.now() - started;
      perf.recordRest(request.routeOptions?.url ?? 'unmatched', ms);
      reply.header('Server-Timing', `app;dur=${ms.toFixed(1)}`);
    }
    return payload;
  });
  // JSON APIs (stations ~360 KB, trip geometry ~100 KB) went out uncompressed. Brotli at a
  // low quality keeps the per-request CPU small; PMTiles and pre-compressed assets are skipped.
  await app.register(fastifyCompress, {
    threshold: 1024,
    encodings: ['br', 'gzip'],
    brotliOptions: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } },
  });
  const log = (message: string) => app.log.info(message);
  const warn = (message: string) => app.log.warn(message);

  // Fixture mode serves the same iRail JSON offline, without a rate limit.
  const fixture = config.iRailFixture ? loadFixture(config.iRailFixture) : null;
  const client = fixture
    ? new IrailClient(config, { fetch: fixtureFetch(fixture, clock), limiter: null, clock })
    : new IrailClient(config, { clock });
  let geometry: GeometryService | null = null;
  const feed = new IrailFeed({
    client,
    mode: fixture ? 'fixture' : 'live',
    clock,
    dataDir: config.dataDir,
    log,
    warn,
    persist: !fixture,
    hooks: {
      warmTrip: (trip) => geometry?.warmTrip(trip) ?? Promise.resolve(),
      forgetTrip: (tripId) => geometry?.forgetTrip(tripId),
    },
  });
  const stationsStart = performance.now();
  await feed.loadStations();
  perf.phase('stationsLoad', performance.now() - stationsStart);
  const geometryStart = performance.now();
  geometry = new GeometryService(config, () => feed.schedule, log, warn);
  perf.phase('geometryInit', performance.now() - geometryStart);
  perf.phase('geometryCacheLoad', geometry.cacheLoadMs);
  if (fixture) {
    const warmStart = performance.now();
    await feed.warmUp();
    perf.phase('fixtureWarmUp', performance.now() - warmStart);
  }
  const compositions = new CompositionService(config, log, clock, client);
  const engine = new Engine(
    config,
    () => feed.schedule,
    geometry,
    (serviceDate) => feed.tripsFor(serviceDate),
    compositions,
  );
  const firstTickStart = performance.now();
  engine.tick(clock());
  perf.phase('firstTick', performance.now() - firstTickStart);

  registerRoutes(app, { config, feed, engine, geometry, now: clock, perf });

  // In production the built SPA is served by the same process (Docker image has no nginx).
  const webDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  if (existsSync(join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDist,
      // `npm run build:web` writes .br/.gz next to every asset.
      preCompressed: true,
      setHeaders: (response, filePath) => {
        if (filePath.endsWith('index.html')) response.header('Cache-Control', 'no-cache');
        else if (/[\\/]assets[\\/]/.test(filePath)) {
          response.header('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });
    app.setNotFoundHandler((request, reply) => {
      const isApi = request.url.startsWith('/api') || request.url.startsWith('/ws');
      if (request.method === 'GET' && !isApi) return reply.sendFile('index.html');
      return reply.code(404).send({ error: 'Not found' });
    });
  }

  const socket = new TrainSocket(app.server, engine, () => feed.mode, clock, compositions, perf);
  socket.start();
  feed.start();
  geometry.startAutosave();
  compositions.start();
  const compositionFill = setInterval(() => compositions.backgroundFill(engine.snapshot(clock()), clock()), 10_000);
  compositionFill.unref();
  perf.phase('ready', performance.now() - bootStart);

  const stopGeometry = geometry;
  app.addHook('onClose', async () => {
    compositions.stop();
    clearInterval(compositionFill);
    await feed.stop();
    stopGeometry.stop();
  });
  const shutdown = () => void app.close();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { app, config, feed, engine, geometry, compositions, clock, perf };
}

if (process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js')) {
  // Node's loader does not override variables that are already set in the environment.
  const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const { app, config } = await buildServer();
  try {
    await app.listen({ port: config.port, host: '0.0.0.0' });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
  }
}
