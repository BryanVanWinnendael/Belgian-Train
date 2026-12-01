import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { FeedMode, ServerMessage } from '@belgiantrain/shared';
import type { Engine } from '../engine/engine.js';

/** Skip a diff for a client that is not draining its socket; the next tick supersedes it. */
const MAX_BUFFERED_BYTES = 1_000_000;
const HEARTBEAT_MS = 30_000;

export class TrainSocket {
  private readonly clients = new Set<WebSocket>();
  private readonly alive = new WeakMap<WebSocket, boolean>();

  constructor(
    server: Server,
    private readonly engine: Engine,
    private readonly mode: () => FeedMode,
    private readonly now: () => number,
  ) {
    const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: true, maxPayload: 4096 });
    wss.on('connection', (socket) => {
      this.clients.add(socket);
      this.alive.set(socket, true);
      socket.on('pong', () => this.alive.set(socket, true));
      this.send(socket, { type: 'snapshot', serverNowMs: now(), mode: mode(), trains: engine.snapshot(now()) });
      socket.on('close', () => this.clients.delete(socket));
      socket.on('error', () => this.clients.delete(socket));
    });

    // WebSocket does not notice a half-open TCP connection on its own.
    const heartbeat = setInterval(() => {
      for (const socket of this.clients) {
        if (this.alive.get(socket) === false) {
          this.clients.delete(socket);
          socket.terminate();
          continue;
        }
        this.alive.set(socket, false);
        socket.ping();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
  }

  start(): void {
    const timer = setInterval(() => this.publish(), 1000);
    timer.unref();
  }

  publish(): void {
    if (this.clients.size === 0) return;
    const tick = this.engine.tick(this.now());
    if (tick.upsert.length === 0 && tick.remove.length === 0) return;
    this.broadcast({ type: 'diff', serverNowMs: this.now(), upsert: tick.upsert, remove: tick.remove });
  }

  private broadcast(message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const socket of this.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      socket.send(payload);
    }
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}
