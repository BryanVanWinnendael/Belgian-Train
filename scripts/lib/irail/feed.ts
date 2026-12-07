import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  brusselsDate,
  relevantServiceDates,
  serviceDateBase,
  type FeedMode,
  type IrailStatus,
  type Station,
} from '@belgiantrain/shared';
import type { IrailClient } from './client.js';
import { irailDate, parseLiveboard, parseStations, parseVehicle, type ParsedVehicle } from './parse.js';
import type { Schedule, Trip, TripStop } from './types.js';

/** Geometry hooks: segments are routed before a trip is published, off the tick path. */
export interface TripHooks {
  warmTrip?(trip: Trip): Promise<void>;
  forgetTrip?(tripId: string): void;
}

export interface FeedOptions {
  client: IrailClient;
  mode: FeedMode;
  clock: () => number;
  dataDir: string;
  log: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Live mode keeps stations and trips across restarts. */
  persist: boolean;
  hooks?: TripHooks;
}

interface Pending {
  vehicle: string;
  /** Guessed service date (YYYY-MM-DD) for the vehicle request. */
  serviceDate: string;
  depMs: number;
  addedMs: number;
}

/** Only Belgian stations are polled; trains abroad are still found from their Belgian stops. */
const DISCOVERY_STATION = /^BE\.NMBS\.0088/;
const STATION_REVISIT_MS = 60_000;
const TRIP_REFRESH_MS = 60_000;
const SOON_MS = 30 * 60_000;
const FINISHED_KEEP_MS = 30 * 60_000;
const PENDING_KEEP_MS = 3 * 3600_000;
const MISSING_RETRY_MS = 30 * 60_000;
const SAVE_EVERY_MS = 5 * 60_000;
const STATIONS_MAX_AGE_MS = 7 * 24 * 3600_000;
const IDLE_MS = 1000;
const STALE_AFTER_SEC = 180;

const compactDate = (serviceDate: string) => serviceDate.replace(/-/g, '');
export const tripId = (vehicle: string, serviceDate: string) => `${vehicle}_${compactDate(serviceDate)}`;

/** Converts a parsed vehicle into a trip with times relative to its service date. */
export function tripFromVehicle(parsed: ParsedVehicle, fetchedAtMs: number): Trip {
  const base = serviceDateBase(parsed.serviceDate);
  const last = parsed.stops.length - 1;
  const stops: TripStop[] = parsed.stops.map((stop, index) => ({
    stopId: stop.station.id,
    arrSec: stop.schedArr - base,
    depSec: stop.schedDep - base,
    arrDelaySec: stop.arrDelay,
    depDelaySec: stop.depDelay,
    // The first stop has no arrival and the last no departure.
    skipped: index === 0 ? stop.depCanceled : index === last ? stop.arrCanceled : stop.arrCanceled && stop.depCanceled,
  }));
  return {
    id: tripId(parsed.vehicle, parsed.serviceDate),
    vehicle: parsed.vehicle,
    category: parsed.category,
    label: parsed.label,
    headsign: parsed.stops[last]!.station.name,
    serviceDate: parsed.serviceDate,
    stops,
    cancelled: stops.every((stop) => stop.skipped),
    fetchedAtMs,
  };
}

/** Predicted epoch ms of the first departure and last arrival, delays included. */
function tripWindow(trip: Trip): { startMs: number; endMs: number } {
  const base = serviceDateBase(trip.serviceDate);
  const first = trip.stops[0]!;
  const last = trip.stops[trip.stops.length - 1]!;
  return {
    startMs: (base + first.depSec + first.depDelaySec) * 1000,
    endMs: (base + last.arrSec + last.arrDelaySec) * 1000,
  };
}

/**
 * Builds the timetable from iRail alone, one request at a time under the shared rate limit.
 *
 * Each step picks the most useful request:
 * - liveboards discover trains; the station that has waited longest (weighted by how busy
 *   it is) goes first, and no station is read more than once a minute;
 * - newly discovered vehicles are fetched, earliest departure first;
 * - otherwise the running (or about to depart) trip with the oldest data is refreshed.
 *
 * A higher IRAIL_MAX_RPS simply makes every loop shorter, so delays are fresher.
 */
export class IrailFeed {
  readonly schedule: Schedule = { stations: new Map(), tripsById: new Map() };
  private readonly lastVisit = new Map<string, number>();
  private importance = new Map<string, number>();
  private readonly pending = new Map<string, Pending>();
  /** Pending keys already answered (wrong date guess or unknown vehicle) → retry time. */
  private readonly resolved = new Map<string, number>();
  private byDate: Map<string, Trip[]> | null = null;
  private steps = 0;
  private running = false;
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private lastPruneMs = 0;
  private lastSaveMs = 0;
  private stationsLoaded = false;
  private readonly warn: (msg: string) => void;

  constructor(private readonly options: FeedOptions) {
    this.warn = options.warn ?? options.log;
  }

  get ready(): boolean {
    return this.stationsLoaded;
  }

  get mode(): FeedMode {
    return this.options.mode;
  }

  /** Trips of one service date, cached until the next change. */
  tripsFor(serviceDate: string): Trip[] {
    if (!this.byDate) {
      this.byDate = new Map();
      for (const trip of this.schedule.tripsById.values()) {
        const list = this.byDate.get(trip.serviceDate);
        if (list) list.push(trip);
        else this.byDate.set(trip.serviceDate, [trip]);
      }
    }
    return this.byDate.get(serviceDate) ?? [];
  }

  importanceOf(stationId: string): number {
    return this.importance.get(stationId) ?? 0;
  }

  /** Station list (persisted copy when fresh), then the persisted trips of today/yesterday. */
  async loadStations(): Promise<void> {
    const file = join(this.options.dataDir, 'irail-stations.json');
    let stations: Station[] | null = null;
    if (this.options.persist && existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8')) as { savedAtMs: number; stations: Station[] };
        if (Date.now() - saved.savedAtMs < STATIONS_MAX_AGE_MS) stations = saved.stations;
      } catch (error) {
        this.warn(`irail: ignoring ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!stations) {
      try {
        const response = await this.options.client.get('/v1/stations', {});
        stations = parseStations(response.body);
      } catch (error) {
        // A stale list beats no map at all.
        if (existsSync(file)) {
          stations = (JSON.parse(readFileSync(file, 'utf8')) as { stations: Station[] }).stations;
          this.warn(`irail: station list request failed, using the saved copy: ${String(error)}`);
        } else throw error;
      }
    }
    for (const station of stations) {
      this.schedule.stations.set(station.id, { id: station.id, name: station.name, lat: station.lat, lon: station.lon });
      if (station.importance) this.importance.set(station.id, station.importance);
    }
    this.stationsLoaded = true;
    if (this.options.persist) this.loadTrips();
    this.options.log(
      `irail: ${this.schedule.stations.size} stations, ${this.discoveryStations().length} polled, ` +
        `${this.schedule.tripsById.size} saved trips, ${this.options.client.requestsPerSec || 'unlimited'} req/s`,
    );
  }

  private loadTrips(): void {
    const file = join(this.options.dataDir, 'irail-trips.json');
    if (!existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { trips: Trip[] };
      const dates = new Set(relevantServiceDates(this.options.clock()));
      const now = this.options.clock();
      for (const trip of saved.trips) {
        if (!dates.has(trip.serviceDate) || tripWindow(trip).endMs + FINISHED_KEEP_MS < now) continue;
        this.schedule.tripsById.set(trip.id, trip);
      }
      this.byDate = null;
    } catch (error) {
      this.warn(`irail: ignoring ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  save(): void {
    if (!this.options.persist || !this.stationsLoaded) return;
    mkdirSync(this.options.dataDir, { recursive: true });
    const stations = [...this.schedule.stations.values()].map((station) => ({
      ...station,
      importance: this.importance.get(station.id) ?? 0,
    }));
    writeFileSync(join(this.options.dataDir, 'irail-stations.json'), JSON.stringify({ savedAtMs: Date.now(), stations }));
    writeFileSync(
      join(this.options.dataDir, 'irail-trips.json'),
      JSON.stringify({ savedAtMs: Date.now(), trips: [...this.schedule.tripsById.values()] }),
    );
    this.lastSaveMs = Date.now();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        let worked = false;
        try {
          worked = await this.step();
        } catch (error) {
          this.warn(`irail: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!this.running) break;
        // The client's token bucket paces live requests; fixtures have no limiter.
        if (!worked || this.options.client.limiter === null) await this.sleep(IDLE_MS);
        if (Date.now() - this.lastSaveMs > SAVE_EVERY_MS) this.trySave();
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    this.trySave();
  }

  private trySave(): void {
    try {
      this.save();
    } catch (error) {
      this.warn(`irail: could not save state: ${String(error)}`);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }

  /** Fixture/demo start: read every liveboard once and fetch every vehicle found. */
  async warmUp(): Promise<void> {
    for (const station of this.discoveryStations()) await this.visitStation(station);
    while (this.pending.size > 0) await this.fetchPending();
    // Computes station importance from the trips just found.
    this.prune(this.options.clock());
  }

  /** One request. Returns false when nothing was due. */
  async step(): Promise<boolean> {
    const now = this.options.clock();
    if (now - this.lastPruneMs > 60_000) this.prune(now);
    this.steps += 1;
    // Every other request refreshes the running train with the oldest data (same as server/feed.go).
    if (this.steps % 2 === 0) {
      const stale = this.stalestTrip(now);
      if (stale) {
        await this.fetchVehicle(stale.vehicle, stale.serviceDate, null);
        return true;
      }
    }
    const discoverFirst = this.pending.size < 10 || this.steps % 4 === 1;
    if (discoverFirst) {
      const station = this.nextStation(now);
      if (station) {
        await this.visitStation(station);
        return true;
      }
    }
    if (this.pending.size > 0) {
      await this.fetchPending();
      return true;
    }
    const stale = this.stalestTrip(now);
    if (stale) {
      await this.fetchVehicle(stale.vehicle, stale.serviceDate, null);
      return true;
    }
    if (!discoverFirst) {
      const station = this.nextStation(now);
      if (station) {
        await this.visitStation(station);
        return true;
      }
    }
    return false;
  }

  private discoveryStations(): string[] {
    return [...this.schedule.stations.keys()].filter((id) => DISCOVERY_STATION.test(id));
  }

  private nextStation(now: number): string | null {
    let best: string | null = null;
    let bestScore = -1;
    for (const id of this.discoveryStations()) {
      const visited = this.lastVisit.get(id);
      if (visited !== undefined && now - visited < STATION_REVISIT_MS) continue;
      // Never-visited stations go first, busy ones before quiet ones.
      const waited = visited === undefined ? 1e12 : now - visited;
      const score = waited * (1 + Math.sqrt(this.importance.get(id) ?? 0));
      if (score > bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  private async visitStation(stationId: string): Promise<void> {
    const now = this.options.clock();
    this.lastVisit.set(stationId, now);
    const response = await this.options.client.get('/v1/liveboard', { id: stationId, arrdep: 'departure' });
    for (const departure of parseLiveboard(response.body)) {
      const depMs = departure.time * 1000;
      // A departure shortly after midnight usually belongs to a train that started the day before.
      const serviceDate = brusselsDate(depMs - 3 * 3600_000);
      const key = tripId(departure.vehicle, serviceDate);
      if (this.schedule.tripsById.has(key) || this.pending.has(key)) continue;
      const retry = this.resolved.get(key);
      if (retry !== undefined && retry > now) continue;
      this.pending.set(key, { vehicle: departure.vehicle, serviceDate, depMs, addedMs: now });
    }
  }

  private async fetchPending(): Promise<void> {
    let bestKey: string | null = null;
    let best: Pending | null = null;
    for (const [key, entry] of this.pending) {
      if (!best || entry.depMs < best.depMs) {
        best = entry;
        bestKey = key;
      }
    }
    if (!best || !bestKey) return;
    this.pending.delete(bestKey);
    await this.fetchVehicle(best.vehicle, best.serviceDate, bestKey);
  }

  private stalestTrip(now: number): Trip | null {
    let best: Trip | null = null;
    for (const trip of this.schedule.tripsById.values()) {
      if (now - trip.fetchedAtMs < TRIP_REFRESH_MS) continue;
      const { startMs, endMs } = tripWindow(trip);
      if (startMs - SOON_MS > now || endMs < now) continue;
      if (!best || trip.fetchedAtMs < best.fetchedAtMs) best = trip;
    }
    return best;
  }

  private async fetchVehicle(vehicle: string, serviceDate: string, pendingKey: string | null): Promise<void> {
    const now = this.options.clock();
    const response = await this.options.client.get('/v1/vehicle', {
      id: `BE.NMBS.${vehicle}`,
      date: irailDate(serviceDate),
    });
    const parsed = parseVehicle(response.body);
    if (!parsed) {
      if (pendingKey) this.resolved.set(pendingKey, now + MISSING_RETRY_MS);
      // A known trip that disappeared keeps its last data until it is pruned.
      const known = this.schedule.tripsById.get(tripId(vehicle, serviceDate));
      if (known) known.fetchedAtMs = now;
      return;
    }
    const trip = tripFromVehicle(parsed, now);
    if (pendingKey && pendingKey !== trip.id) this.resolved.set(pendingKey, now + PENDING_KEEP_MS);
    for (const stop of parsed.stops) {
      if (!this.schedule.stations.has(stop.station.id)) this.schedule.stations.set(stop.station.id, stop.station);
    }
    await this.publish(trip);
  }

  private async publish(trip: Trip): Promise<void> {
    const previous = this.schedule.tripsById.get(trip.id);
    const route = (t: Trip) => t.stops.map((stop) => stop.stopId).join('|');
    const changed = !previous || route(previous) !== route(trip);
    if (changed) await this.options.hooks?.warmTrip?.(trip);
    this.schedule.tripsById.set(trip.id, trip);
    if (previous && changed) this.options.hooks?.forgetTrip?.(trip.id);
    this.byDate = null;
  }

  private prune(now: number): void {
    this.lastPruneMs = now;
    const dates = new Set(relevantServiceDates(now));
    let removed = 0;
    for (const [id, trip] of this.schedule.tripsById) {
      if (dates.has(trip.serviceDate) && tripWindow(trip).endMs + FINISHED_KEEP_MS >= now) continue;
      this.schedule.tripsById.delete(id);
      this.options.hooks?.forgetTrip?.(id);
      removed += 1;
    }
    if (removed > 0) this.byDate = null;
    for (const [key, entry] of this.pending) if (now - entry.addedMs > PENDING_KEEP_MS) this.pending.delete(key);
    for (const [key, retry] of this.resolved) if (retry < now) this.resolved.delete(key);

    // Busy stations get polled more often; counts from today's known trips.
    if (this.schedule.tripsById.size > 0) {
      const counts = new Map<string, number>();
      for (const trip of this.schedule.tripsById.values()) {
        for (const stop of trip.stops) counts.set(stop.stopId, (counts.get(stop.stopId) ?? 0) + 1);
      }
      for (const [id, count] of counts) counts.set(id, Math.max(count, this.importance.get(id) ?? 0));
      this.importance = counts;
    }
  }

  status(): IrailStatus {
    const now = this.options.clock();
    const stats = this.options.client.stats;
    let oldest: number | null = null;
    for (const trip of this.schedule.tripsById.values()) {
      const { startMs, endMs } = tripWindow(trip);
      if (startMs > now || endMs < now) continue;
      const age = (now - trip.fetchedAtMs) / 1000;
      if (oldest === null || age > oldest) oldest = age;
    }
    let cycle: number | null = null;
    const polled = this.discoveryStations();
    if (polled.length > 0 && polled.every((id) => this.lastVisit.has(id))) {
      cycle = Math.max(...polled.map((id) => (now - this.lastVisit.get(id)!) / 1000));
    }
    const ageSec = stats.lastFetchMs === null ? null : Math.max(0, (now - stats.lastFetchMs) / 1000);
    return {
      requestsPerSec: this.options.client.requestsPerSec,
      stations: this.schedule.stations.size,
      trips: this.schedule.tripsById.size,
      oldestRunningAgeSec: oldest === null ? null : Math.round(oldest),
      discoveryCycleSec: cycle === null ? null : Math.round(cycle),
      lastFetchMs: stats.lastFetchMs,
      ageSec: ageSec === null ? null : Math.round(ageSec),
      stale: this.options.mode === 'live' && (ageSec === null || ageSec > STALE_AFTER_SEC),
      errors: stats.errors,
      rateLimited: stats.rateLimited,
    };
  }
}
