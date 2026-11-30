import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { FeedMode, ServerMessage } from '@belgiantrain/shared';
import type { Engine } from '../engine/engine.js';

export class TrainSocket {
  private readonly clients = new Set<WebSocket>();

  constructor(
    server: Server,
    private readonly engine: Engine,
    private readonly mode: () => FeedMode,
    private readonly now: () => number,
  ) {
    const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: true });
    wss.on('connection', (socket) => {
      this.clients.add(socket);
      this.send(socket, { type: 'snapshot', serverNowMs: now(), mode: mode(), trains: engine.tick(now()).trains });
      socket.on('close', () => this.clients.delete(socket));
      socket.on('error', () => this.clients.delete(socket));
    });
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
      if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    }
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}
