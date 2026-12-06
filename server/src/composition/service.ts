import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endCabKinds, type CompositionSummary, type TrainView } from '@belgiantrain/shared';
import type { Config } from '../config.js';
import { IrailClient } from '../irail/client.js';
import { irailDate } from '../irail/parse.js';
import { irailTrainId, parseComposition, unitKinds, type ParsedComposition } from './parse.js';

interface CacheEntry {
  expiresAt: number;
  summary: CompositionSummary | null;
  negative: boolean;
}

interface QueueItem {
  train: TrainView;
  id: string;
  serviceDate: string;
  attempts: number;
}

interface Defaults {
  unitLengthM: number;
  categories: Record<string, number>;
}

function loadDefaults(): Defaults {
  try {
    const path = fileURLToPath(new URL('../../../config/composition-defaults.json', import.meta.url));
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Defaults>;
    return {
      unitLengthM: parsed.unitLengthM ?? 26,
      categories: parsed.categories ?? { default: 3 },
    };
  } catch {
    return { unitLengthM: 26, categories: { default: 3 } };
  }
}

/** Coalesce units into the compact summary the browser needs to draw cars. */
function toSummary(parsed: ParsedComposition): CompositionSummary {
  const materials = [
    ...new Set(
      parsed.units
        .map((unit) => unit.parentType)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  return {
    units: parsed.units.map((unit) => unit.lengthM),
    kinds: unitKinds(parsed.units),
    source: parsed.source || 'irail',
    carCount: parsed.units.length,
    totalLengthM: Math.round(parsed.totalLengthM * 10) / 10,
    materials,
    segments: parsed.segments.length,
  };
}

export class CompositionService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Set<string>();
  private readonly queue: QueueItem[] = [];
  private readonly client: IrailClient;
  private readonly defaults = loadDefaults();
  private readonly cacheFile: string;
  private pumping = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly config: Config,
    private readonly log: (message: string) => void = () => undefined,
    private readonly clock: () => number = Date.now,
    client?: IrailClient,
  ) {
    this.client = client ?? new IrailClient(config, { clock });
    this.cacheFile = join(config.dataDir, 'composition-cache.json');
    this.restore();
  }

  get enabled(): boolean {
    return this.config.compositionEnabled;
  }

  get fetchMinZoom(): number {
    return this.config.compositionFetchMinZoom;
  }

  /** Always returns a drawable summary: cache, or a documented placeholder estimate. */
  summaryFor(train: TrainView, nowMs: number): CompositionSummary {
    const id = irailTrainId(train.label);
    if (id) {
      const entry = this.cache.get(`${id}|${train.serviceDate}`);
      if (entry && entry.expiresAt > nowMs && entry.summary) return entry.summary;
    }
    return this.estimate(train.category);
  }

  estimate(category: string): CompositionSummary {
    const count = Math.max(1, Math.round(this.defaults.categories[category] ?? this.defaults.categories.default ?? 3));
    const length = this.defaults.unitLengthM;
    return {
      units: Array.from({ length: count }, () => length),
      kinds: endCabKinds(count),
      source: 'estimated',
      carCount: count,
      totalLengthM: length * count,
      segments: 1,
    };
  }

  /** Add a train to the priority queue, if it can be mapped and is not cached/in flight. */
  enqueue(train: TrainView, nowMs: number): void {
    if (!this.config.compositionEnabled) return;
    if (train.cancelled) return;
    const id = irailTrainId(train.label);
    if (!id) return;
    const key = `${id}|${train.serviceDate}`;
    const entry = this.cache.get(key);
    if (entry && entry.expiresAt > nowMs) return;
    if (this.inFlight.has(key) || this.queue.some((item) => item.id === key)) return;
    this.queue.push({ train, id, serviceDate: train.serviceDate, attempts: 0 });
    void this.pump();
  }

  /** Called from the WebSocket when a client reports its viewport (≤ once per second). */
  prioritise(trains: readonly TrainView[], zoom: number, nowMs: number): void {
    if (!this.config.compositionEnabled || zoom < this.config.compositionFetchMinZoom) return;
    for (const train of trains) this.enqueue(train, nowMs);
  }

  /** Optional low-priority fill, off by default. */
  backgroundFill(trains: TrainView[], nowMs: number): void {
    if (!this.config.compositionEnabled || !this.config.compositionBackground) return;
    const candidates = trains.filter((train) => !train.cancelled).slice(0, 3);
    for (const train of candidates) this.enqueue(train, nowMs);
  }

  start(): void {
    if (!this.config.compositionEnabled || this.timer) return;
    this.timer = setInterval(() => void this.pump(), 5000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get stats() {
    let positive = 0;
    let negative = 0;
    for (const entry of this.cache.values()) {
      if (entry.negative) negative += 1;
      else positive += 1;
    }
    return { positive, negative, queued: this.queue.length, inFlight: this.inFlight.size };
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && this.config.compositionEnabled) {
        const item = this.queue.shift()!;
        const key = `${item.id}|${item.serviceDate}`;
        if (this.inFlight.has(key)) continue;
        this.inFlight.add(key);
        try {
          await this.fetchInto(item, key);
        } catch (error) {
          if (item.attempts < 2) {
            item.attempts += 1;
            this.queue.push(item);
          } else {
            this.log(`composition failed for ${item.id}: ${error instanceof Error ? error.message : String(error)}`);
          }
        } finally {
          this.inFlight.delete(key);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async fetchInto(item: QueueItem, key: string): Promise<void> {
    // The shared client waits for the process-wide token bucket and handles 429s.
    const response = await this.client.get('/v1/composition', { id: item.id, date: irailDate(item.serviceDate) });
    const now = this.clock();
    const parsed = response.body ? parseComposition(response.body, this.config.defaultUnitLengthM) : null;
    if (!parsed) {
      this.cache.set(key, { expiresAt: now + this.config.compositionNegativeTtlMin * 60_000, summary: null, negative: true });
      return;
    }
    const summary = toSummary(parsed);
    const running = now >= item.train.depMs;
    const ttlMin = running ? this.config.compositionTtlRunningMin : this.config.compositionTtlBeforeMin;
    const cacheControl = response.cacheControl;
    const maxAge = /max-age=(\d+)/.exec(cacheControl)?.[1];
    const ttlMs = Math.max(ttlMin * 60_000, maxAge ? Number(maxAge) * 1000 : 0);
    this.cache.set(key, { expiresAt: now + ttlMs, summary, negative: false });
    if (parsed.segments.length > 1) this.log(`composition ${item.id}: ${parsed.segments.length} segments (using the first)`);
    this.persist();
  }

  private persist(): void {
    try {
      const rows = [...this.cache.entries()].map(([key, entry]) => ({ key, ...entry }));
      writeFileSync(this.cacheFile, JSON.stringify(rows));
    } catch {
      // Cache persistence is only used by scripts/composition-stats.
    }
  }

  private restore(): void {
    try {
      const rows = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as Array<{ key: string } & CacheEntry>;
      for (const row of rows) {
        // Entries cached before unit kinds existed may carry 0 m lengths; refetch those.
        if (row?.summary && !row.summary.kinds) continue;
        if (row && typeof row.key === 'string') this.cache.set(row.key, row);
      }
    } catch {
      // No cache yet.
    }
  }
}
