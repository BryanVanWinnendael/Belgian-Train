import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { brusselsDate, gtfsTimeToEpoch, relevantServiceDates } from '@belgiantrain/shared';
import { loadConfig } from '../src/config.js';
import { parseGtfsZip, serviceActiveOn } from '../src/gtfs/parse.js';

const fixture = () => readFile('fixtures/gtfs.zip');

describe('static GTFS ingest', () => {
  it('parses the fixture feed into stations, routes and trips', async () => {
    const schedule = await parseGtfsZip(await fixture());
    expect(schedule.trips).toHaveLength(6);
    expect(schedule.stations.size).toBe(6);
    expect(schedule.routes.size).toBe(4);
    expect(schedule.shapes.size).toBe(2);
    expect(schedule.version).toBe('fixture-1');
    expect(schedule.tripsById.get('IC3033')?.stops.map((stop) => stop.stopId)).toEqual(['BRU', 'BRN', 'ANT']);
  });

  it('uses parent station coordinates for child platforms', async () => {
    const schedule = await parseGtfsZip(await fixture());
    expect(schedule.stations.get('BRU1')).toMatchObject({ lat: 50.8359, lon: 4.3367 });
  });

  it('resolves active service dates with calendar_dates exceptions', async () => {
    const schedule = await parseGtfsZip(await fixture());
    expect(serviceActiveOn(schedule, 'WD', '2026-06-16')).toBe(true);
    expect(serviceActiveOn(schedule, 'WD', '2026-06-15')).toBe(false);
    expect(serviceActiveOn(schedule, 'MISSING', '2026-06-16')).toBe(false);
    const nowMs = gtfsTimeToEpoch('2026-06-16', '00:10:00') * 1000;
    expect(brusselsDate(nowMs)).toBe('2026-06-16');
    expect(relevantServiceDates(nowMs)).toEqual(['2026-06-15', '2026-06-16']);
  });

  it('configures a demo clock at the requested Brussels time', async () => {
    const demoConfig = loadConfig({ DEMO_TIME: '08:15' });
    const clock = (await import('../src/config.js')).createClock(demoConfig, () => Date.UTC(2026, 5, 15, 6, 0, 0));
    expect(brusselsDate(clock())).toBe('2026-06-15');
    expect(new Date(clock()).toISOString()).toBe('2026-06-15T06:15:00.000Z');
  });
});
