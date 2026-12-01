import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gtfsTimeToEpoch } from '@belgiantrain/shared';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine/engine.js';
import { GeometryService } from '../src/geometry/service.js';
import { parseGtfsZip, serviceActiveOn } from '../src/gtfs/parse.js';

async function makeEngine() {
  // Isolated data dir: otherwise a locally built rail graph changes the fallback path.
  const config = {
    ...loadConfig({ GTFS_STATIC_PATH: 'fixtures/gtfs.zip' }),
    dataDir: mkdtempSync(join(tmpdir(), 'belgiantrain-engine-')),
  };
  const schedule = await parseGtfsZip(await readFile('fixtures/gtfs.zip'));
  const geometry = new GeometryService(config, () => schedule, () => undefined);
  return {
    config,
    schedule,
    geometry,
    engine: new Engine(config, () => schedule, geometry, (serviceDate) =>
      schedule.trips.filter((trip) => serviceActiveOn(schedule, trip.serviceId, serviceDate)),
    ),
  };
}

const epoch = (date: string, time: string) => gtfsTimeToEpoch(date, time) * 1000;

describe('schedule-only position engine', () => {
  it('places a train on the correct segment and estimates average speed', async () => {
    const { engine } = await makeEngine();
    const tick = engine.tick(epoch('2026-06-16', '08:15:00'));
    const train = tick.trains.find((view) => view.id === 'IC3033');
    expect(train).toMatchObject({ state: 'MOVING', delaySec: 0, category: 'IC', label: 'IC 3033' });
    expect(train?.segment).toMatchObject({ fromStopId: 'BRN', toStopId: 'ANT', approximate: false });
    expect(train?.speedKmh).toBeGreaterThan(0);
    expect(train?.nextStopId).toBe('ANT');
  });

  it('reports dwell at a station and hides trains outside their trip', async () => {
    const { engine } = await makeEngine();
    const dwell = engine.tick(epoch('2026-06-16', '08:08:30')).trains.find((view) => view.id === 'IC3033');
    expect(dwell).toMatchObject({ state: 'AT_STATION', atStopId: 'BRN', speedKmh: 0 });
    expect(engine.tick(epoch('2026-06-16', '07:00:00')).trains).toHaveLength(0);
    expect(engine.tick(epoch('2026-06-16', '12:00:00')).trains).toHaveLength(0);
  });

  it('handles a trip crossing midnight using yesterday’s service date', async () => {
    const { engine } = await makeEngine();
    // 2026-06-15 has a calendar_dates removal in the fixture; use the 17th.
    const tick = engine.tick(epoch('2026-06-17', '24:10:00'));
    const train = tick.trains.find((view) => view.id === 'P7001');
    expect(train).toMatchObject({ serviceDate: '2026-06-17', state: 'MOVING', nextStopId: 'ANT' });
    expect(train?.segment?.fromStopId).toBe('BRU');
  });

  it('uses a straight-line fallback when no shape exists', async () => {
    const { geometry } = await makeEngine();
    expect(geometry.get('BRU', 'GEN', null)).toMatchObject({ approximate: true });
    expect(geometry.get('BRU', 'BRN', 'sh_bru_ant').points.length).toBe(3);
  });

  it('only broadcasts on state changes, not on every clock tick', async () => {
    const { engine } = await makeEngine();
    engine.tick(epoch('2026-06-16', '08:15:00'));
    const steady = engine.tick(epoch('2026-06-16', '08:15:01'));
    expect(steady.upsert).toHaveLength(0);
    expect(steady.remove).toHaveLength(0);
    const changed = engine.tick(epoch('2026-06-16', '08:31:00'));
    expect(changed.remove).toContain('IC3033');
  });

  it('returns a full stop list for the detail panel', async () => {
    const { engine } = await makeEngine();
    const detail = engine.detail('IC3033', '2026-06-16', epoch('2026-06-16', '08:15:00'));
    expect(detail?.stops).toHaveLength(3);
    expect(detail?.stops[1]).toMatchObject({ stopId: 'BRN', name: 'Brussel-Noord/Nord' });
    expect(detail?.speedKmh).toBeGreaterThan(0);
  });

  it('returns no detail once the trip has finished', async () => {
    const { engine } = await makeEngine();
    expect(engine.detail('IC3033', '2026-06-16', epoch('2026-06-16', '09:00:00'))).toBeNull();
  });
});
