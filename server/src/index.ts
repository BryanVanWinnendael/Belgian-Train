import Fastify from 'fastify';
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
  const log = (message: string) => app.log.info(message);
  const store = new ScheduleStore(config, log);
  await store.loadInitial();
  const geometry = new GeometryService(config, () => store.schedule, log);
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
  const { app, config } = await buildServer();
  try {
    await app.listen({ port: config.port, host: '0.0.0.0' });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
  }
}
