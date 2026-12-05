/** Station and trip data for the offline scripts, from the same sources the server uses. */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Station } from '@belgiantrain/shared';
import type { Config } from '../server/src/config.js';
import { IrailClient } from '../server/src/irail/client.js';
import { IrailFeed } from '../server/src/irail/feed.js';
import type { Schedule, Trip } from '../server/src/irail/types.js';

/**
 * `file` may be data/irail-stations.json or an iRail fixture (both have `stations`).
 * Without it: the server's saved station list, else one /v1/stations request.
 */
export async function loadStations(config: Config, file?: string | null): Promise<Schedule> {
  if (file) {
    const { stations } = JSON.parse(readFileSync(resolve(file), 'utf8')) as { stations: Station[] };
    return { stations: new Map(stations.map((station) => [station.id, station])), tripsById: new Map() };
  }
  const feed = new IrailFeed({
    client: new IrailClient(config),
    mode: 'live',
    clock: Date.now,
    dataDir: config.dataDir,
    log: console.log,
    warn: console.warn,
    persist: true,
  });
  await feed.loadStations();
  return { stations: feed.schedule.stations, tripsById: new Map() };
}

/** Every trip the server has saved (data/irail-trips.json), regardless of date. */
export function savedTrips(config: Config): Trip[] {
  const file = join(config.dataDir, 'irail-trips.json');
  if (!existsSync(file)) return [];
  return (JSON.parse(readFileSync(file, 'utf8')) as { trips: Trip[] }).trips;
}
