import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { registerRoutes } from './api/routes.js';
import { TrainSocket } from './api/ws.js';
import { createClock, loadConfig } from './config.js';
import { Engine } from './engine/engine.js';
import { GeometryService } from './geometry/service.js';
import { ScheduleStore } from './gtfs/store.js';
import { RealtimeStore } from './realtime/poller.js';

export async function buildServer(env: NodeJS.ProcessEnv = process.env) {
  const config = loadConfig(env);
  const clock = createClock(config);
  const app = Fastify({ logger: { level: config.logLevel } });
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    return payload;
  });
  const log = (message: string) => app.log.info(message);
  const store = new ScheduleStore(config, log);
  await store.loadInitial();
  const geometry = new GeometryService(config, () => store.schedule, log, (message) => app.log.warn(message));
  const realtime = new RealtimeStore(config, () => store.schedule, log, clock);
  const engine = new Engine(
    config,
    () => store.schedule,
    geometry,
    (serviceDate) => store.activeTrips(serviceDate),
    (trip, serviceDate) => realtime.predictionFor(trip, serviceDate),
  );

  registerRoutes(app, {
    config,
    store,
    engine,
    geometry,
    mode: () => realtime.mode,
    now: clock,
    realtimeStatus: () => realtime.status,
  });

  // In production the built SPA is served by the same process (Docker image has no nginx).
  const webDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  if (existsSync(join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((request, reply) => {
      const isApi = request.url.startsWith('/api') || request.url.startsWith('/ws');
      if (request.method === 'GET' && !isApi) return reply.sendFile('index.html');
      return reply.code(404).send({ error: 'Not found' });
    });
  }

  const socket = new TrainSocket(app.server, engine, () => realtime.mode, clock);
  socket.start();
  realtime.start();
  store.startDailyRefresh(() => log('static feed version changed; clients will receive new trips on next tick'));

  const shutdown = () => {
    store.stop();
    realtime.stop();
    void app.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { app, config, store, engine, geometry, realtime, clock };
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
