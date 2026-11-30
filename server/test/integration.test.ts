import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMessage } from '@belgiantrain/shared';
import { buildServer } from '../src/index.js';

const openServers: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  for (const server of openServers.splice(0)) await server.close();
});

async function start() {
  const built = await buildServer({
    GTFS_STATIC_PATH: 'fixtures/gtfs.zip',
    DEMO_TIME: '08:15',
    LOG_LEVEL: 'silent',
  });
  await built.app.listen({ port: 0, host: '127.0.0.1' });
  openServers.push(built.app);
  const address = built.app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { ...built, port };
}

function connect(port: number): Promise<{ socket: WebSocket; first: ServerMessage }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.once('error', reject);
    socket.once('message', (data) => resolve({ socket, first: JSON.parse(data.toString()) as ServerMessage }));
  });
}

describe('server integration', () => {
  it('serves stations and a health snapshot, then streams a WebSocket snapshot', async () => {
    const { app, port } = await start();
    const stations = await app.inject({ method: 'GET', url: '/api/stations' });
    expect(stations.json()).toHaveLength(6);

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.json()).toMatchObject({ mode: 'schedule-only', staticFeed: { version: 'fixture-1' } });

    const { socket, first } = await connect(port);
    expect(first.type).toBe('snapshot');
    if (first.type !== 'snapshot') throw new Error('expected snapshot');
    expect(first.trains.some((train) => train.id === 'IC3033')).toBe(true);
    expect(first.serverNowMs).toBeGreaterThan(0);
    socket.close();
  });

  it('sends a diff after the engine state changes', async () => {
    const { port, engine, clock } = await start();
    const { socket, first } = await connect(port);
    if (first.type !== 'snapshot') throw new Error('expected snapshot');
    const diff = new Promise<ServerMessage>((resolve) => {
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as ServerMessage;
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
    if (message.type === 'diff') expect(message.upsert.some((train) => train.id === 'IC3033')).toBe(true);
    socket.close();
  });
});
