import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks';
import type { HealthPercentiles, HealthPerf } from '@belgiantrain/shared';

const RING = 600;
const LONG_TASK_MS = 50;

function pushRing(ring: number[], value: number): void {
  ring.push(value);
  if (ring.length > RING) ring.shift();
}

function percentiles(values: number[]): HealthPercentiles {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0, count: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;
  return {
    p50: Math.round(at(0.5) * 10) / 10,
    p95: Math.round(at(0.95) * 10) / 10,
    p99: Math.round(at(0.99) * 10) / 10,
    max: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
    count: sorted.length,
  };
}

/**
 * Startup and steady-state timings exposed through `/api/health` and `Server-Timing`.
 * Kept deliberately small: fixed ring buffers, no per-request objects, no timers.
 */
export class Perf {
  readonly startedAt = Date.now();
  private readonly phases = new Map<string, number>();
  private readonly ticks: number[] = [];
  private readonly wsRaw: number[] = [];
  private readonly wsGzip: number[] = [];
  private readonly rest = new Map<string, number[]>();
  private readonly longTasks: number[] = [];
  private readonly eventLoop: IntervalHistogram;
  private wsSnapshots = 0;
  private wsDiffs = 0;

  constructor() {
    this.eventLoop = monitorEventLoopDelay({ resolution: 20 });
    this.eventLoop.enable();
  }

  phase(name: string, ms: number): void {
    this.phases.set(name, Math.round(ms * 10) / 10);
  }

  async time<T>(name: string, work: () => Promise<T> | T): Promise<T> {
    const start = performance.now();
    try {
      return await work();
    } finally {
      this.phase(name, performance.now() - start);
    }
  }

  recordTick(ms: number): void {
    pushRing(this.ticks, ms);
    if (ms > LONG_TASK_MS) pushRing(this.longTasks, ms);
  }

  recordRest(route: string, ms: number): void {
    const list = this.rest.get(route) ?? [];
    pushRing(list, ms);
    this.rest.set(route, list);
  }

  recordWsSnapshot(rawBytes: number, gzipBytes: number): void {
    this.wsSnapshots += 1;
    pushRing(this.wsRaw, rawBytes);
    pushRing(this.wsGzip, gzipBytes);
  }

  recordWsDiff(rawBytes: number): void {
    this.wsDiffs += 1;
    pushRing(this.wsRaw, rawBytes);
  }

  snapshot(): HealthPerf {
    const lastRaw = this.wsRaw[this.wsRaw.length - 1] ?? 0;
    const lastGzip = this.wsGzip[this.wsGzip.length - 1] ?? 0;
    const rest: Record<string, HealthPercentiles> = {};
    for (const [route, values] of this.rest) rest[route] = percentiles(values);
    return {
      uptimeMs: Date.now() - this.startedAt,
      phases: Object.fromEntries(this.phases),
      eventLoop: {
        p99Ms: Math.round((this.eventLoop.percentile(99) / 1e6) * 10) / 10,
        maxMs: Math.round((this.eventLoop.max / 1e6) * 10) / 10,
        longTasks: this.longTasks.length,
      },
      tick: percentiles(this.ticks),
      ws: {
        snapshotRawBytes: Math.max(...this.wsRaw, 0),
        snapshotGzipBytes: Math.max(...this.wsGzip, 0),
        lastRawBytes: lastRaw,
        lastGzipBytes: lastGzip,
        snapshots: this.wsSnapshots,
        diffs: this.wsDiffs,
      },
      rest,
    };
  }
}
