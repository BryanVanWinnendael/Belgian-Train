import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.js';
import { parseGtfsZip, serviceActiveOn } from './parse.js';
import type { ParsedTrip, Schedule } from './types.js';

export interface StoreState {
  source: string;
  version: string | null;
  datasetDate: string | null;
  loadedAtMs: number | null;
  error: string | null;
}

export class ScheduleStore {
  private current: Schedule | null = null;
  private state: StoreState = { source: '', version: null, datasetDate: null, loadedAtMs: null, error: null };
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly config: Config, private readonly log: (msg: string) => void) {}

  get schedule(): Schedule {
    if (!this.current) throw new Error('Static GTFS feed is not loaded');
    return this.current;
  }

  get status(): StoreState {
    return { ...this.state };
  }

  async loadInitial(): Promise<void> {
    try {
      await this.refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`static feed load failed: ${message}`);
      const cached = join(this.config.dataDir, 'static.gtfs.zip');
      const buffer = await readFile(cached);
      this.current = await parseGtfsZip(buffer);
      this.state = {
        source: cached,
        version: this.current.version,
        datasetDate: this.current.datasetDate,
        loadedAtMs: Date.now(),
        error: message,
      };
      this.log(`using last good cached feed: ${cached}`);
    }
  }

  /** Returns true when the feed version changed and consumers must rebuild derived state. */
  async refresh(): Promise<boolean> {
    const buffer = await this.readSource();
    const parsed = await parseGtfsZip(buffer);
    const changed = this.current?.version !== parsed.version;
    this.current = parsed;
    this.state = {
      source: this.config.gtfsStaticPath || this.config.gtfsStaticUrl,
      version: parsed.version,
      datasetDate: parsed.datasetDate,
      loadedAtMs: Date.now(),
      error: null,
    };
    if (changed) this.log(`static feed loaded (version ${parsed.version ?? 'unknown'}, ${parsed.trips.length} trips)`);
    return changed;
  }

  private async readSource(): Promise<Buffer> {
    if (this.config.gtfsStaticPath) return readFile(this.config.gtfsStaticPath);
    if (!this.config.gtfsStaticUrl) throw new Error('No GTFS source configured (set GTFS_STATIC_PATH or SNCB_GTFS_STATIC_URL)');
    const headers: Record<string, string> = {};
    if (this.config.apiKey) headers['Ocp-Apim-Subscription-Key'] = this.config.apiKey;
    const response = await fetch(this.config.gtfsStaticUrl, { headers });
    if (!response.ok) throw new Error(`static GTFS download returned HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    const cached = join(this.config.dataDir, 'static.gtfs.zip');
    await writeFile(cached, buffer);
    return buffer;
  }

  startDailyRefresh(onVersionChange: () => void): void {
    if (!this.config.gtfsStaticUrl) return; // local fixture is immutable
    this.timer = setInterval(() => {
      void this.refresh()
        .then((changed) => {
          if (changed) onVersionChange();
        })
        .catch((error: unknown) => {
          this.state.error = error instanceof Error ? error.message : String(error);
          this.log(`daily static refresh failed, keeping last good copy: ${this.state.error}`);
        });
    }, 24 * 60 * 60 * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  activeTrips(serviceDate: string): ParsedTrip[] {
    const schedule = this.schedule;
    return schedule.trips.filter((trip) => serviceActiveOn(schedule, trip.serviceId, serviceDate));
  }
}
