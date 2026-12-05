import type { Server } from 'node:http';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import {
  TrainDictionaryBuilder,
  type CompactDiff,
  type CompactPosition,
  type CompactServerMessage,
  type CompactSnapshot,
  type FeedMode,
  type ViewportMessage,
} from '@belgiantrain/shared';
import type { CompositionService } from '../composition/service.js';
import type { Engine } from '../engine/engine.js';
import type { Perf } from '../perf.js';

/** Skip a diff for a client that is not draining its socket; the next tick supersedes it. */
const MAX_BUFFERED_BYTES = 1_000_000;
const HEARTBEAT_MS = 30_000;
const VIEWPORT_INTERVAL_MS = 1000;
/** Trip ids change over days; past this the dictionary is rebuilt and every client resynced. */
const MAX_DICTIONARY_ENTRIES = 50_000;

export class TrainSocket {
  private readonly clients = new Set<WebSocket>();
  private readonly alive = new WeakMap<WebSocket, boolean>();
  private readonly lastViewport = new WeakMap<WebSocket, number>();
  /** Sockets that missed a diff, and with it dictionary entries; they get a snapshot next. */
  private readonly needsSnapshot = new WeakSet<WebSocket>();
  private dictionary = new TrainDictionaryBuilder();
  /** Snapshot JSON for the current tick, shared by every socket that needs one. */
  private snapshotPayload: string | null = null;

  constructor(
    server: Server,
    private readonly engine: Engine,
    private readonly mode: () => FeedMode,
    private readonly now: () => number,
    private readonly compositions?: CompositionService,
    private readonly perf?: Perf,
  ) {
    const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: true, maxPayload: 4096 });
    wss.on('connection', (socket) => {
      this.clients.add(socket);
      this.alive.set(socket, true);
      socket.on('pong', () => this.alive.set(socket, true));
      this.sendSnapshot(socket);
      socket.on('message', (data) => this.handleViewport(socket, data.toString()));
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

  /** Client viewports decide which trains deserve a real composition first. */
  private handleViewport(socket: WebSocket, raw: string): void {
    if (!this.compositions || socket.readyState !== WebSocket.OPEN) return;
    // Client input: a throw here would escape the ws listener and kill the process.
    let message: Partial<ViewportMessage> | null;
    try {
      message = JSON.parse(raw) as Partial<ViewportMessage> | null;
    } catch {
      return;
    }
    if (!message || message.type !== 'viewport' || !Array.isArray(message.bounds) || message.bounds.length !== 4) return;
    const [west, south, east, north] = message.bounds;
    const zoom = Number(message.zoom);
    if (![west, south, east, north, zoom].every(Number.isFinite) || zoom < this.compositions.fetchMinZoom) return;
    // Each message scans every train; one per second per socket is plenty for prioritising.
    const now = this.now();
    if (now - (this.lastViewport.get(socket) ?? -Infinity) < VIEWPORT_INTERVAL_MS) return;
    this.lastViewport.set(socket, now);
    // Last tick's head positions are at most a second old; good enough to rank by viewport.
    const visible = this.engine.current.filter(
      ({ lon, lat }) =>
        lon !== undefined && lat !== undefined && lon >= west && lon <= east && lat >= south && lat <= north,
    );
    this.compositions.prioritise(visible, zoom, now);
  }

  start(): void {
    const timer = setInterval(() => this.publish(), 1000);
    timer.unref();
  }

  publish(): void {
    this.snapshotPayload = null;
    if (this.clients.size === 0) return;
    const started = performance.now();
    const tick = this.engine.tick(this.now());
    this.perf?.recordTick(performance.now() - started);
    if (this.dictionary.size > MAX_DICTIONARY_ENTRIES) {
      this.dictionary = new TrainDictionaryBuilder();
      for (const socket of this.clients) this.needsSnapshot.add(socket);
    }
    // Positions move every tick even when the state does not. Send them separately so
    // `upsert` stays sparse while the map still gets a fresh head point per second.
    const positions: CompactPosition[] = [];
    for (const train of tick.trains) {
      if (typeof train.lon !== 'number' || typeof train.lat !== 'number') continue;
      // 5 decimals ≈ 1 m: plenty for an estimate, and a third of the bytes of a raw double.
      positions.push([
        this.dictionary.index(train.id),
        Math.round(train.lon * 1e5) / 1e5,
        Math.round(train.lat * 1e5) / 1e5,
        Math.round(train.bearing ?? 0),
      ]);
    }
    if (tick.upsert.length === 0 && tick.remove.length === 0 && positions.length === 0) return;
    const upsert = tick.upsert.map((train) => this.dictionary.encode(train));
    const dict = this.dictionary.delta();
    const message: CompactDiff = {
      type: 'diff',
      serverNowMs: this.now(),
      upsert,
      remove: tick.remove,
      ...(dict ? { dict } : {}),
      ...(positions.length > 0 ? { positions } : {}),
    };
    const payload = JSON.stringify(message);
    this.perf?.recordWsDiff(Buffer.byteLength(payload));
    this.broadcast(payload);
  }

  private sendSnapshot(socket: WebSocket): void {
    // A restart reconnects every client at once; build (and gzip-measure) once per tick.
    if (!this.snapshotPayload) {
      const trains = this.engine.snapshot(this.now());
      const compact = trains.map((train) => this.dictionary.encode(train));
      const message: CompactSnapshot = {
        type: 'snapshot',
        serverNowMs: this.now(),
        mode: this.mode(),
        dict: this.dictionary.full(),
        trains: compact,
      };
      this.snapshotPayload = JSON.stringify(message);
      this.perf?.recordWsSnapshot(
        Buffer.byteLength(this.snapshotPayload),
        gzipSync(this.snapshotPayload, { level: 1 }).length,
      );
    }
    if (socket.readyState === WebSocket.OPEN) socket.send(this.snapshotPayload);
  }

  private broadcast(payload: string): void {
    for (const socket of this.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        this.needsSnapshot.add(socket);
        continue;
      }
      if (this.needsSnapshot.has(socket)) {
        this.needsSnapshot.delete(socket);
        this.sendSnapshot(socket);
      } else socket.send(payload);
    }
  }
}

export type { CompactServerMessage };
