import { describe, expect, it } from 'vitest';
import { serviceTimeToEpoch } from '@belgiantrain/shared';
import { loadConfig } from '../lib/config.js';
import { IrailClient, RateLimitedError, type FetchLike } from '../lib/irail/client.js';
import { IrailFeed, tripFromVehicle } from '../lib/irail/feed.js';
import { fixtureFetch, loadFixture } from '../lib/irail/fixture.js';
import { TokenBucket } from '../lib/irail/limiter.js';
import { irailDate, parseLiveboard, parseVehicle } from '../lib/irail/parse.js';
import { FIXTURE, tempDataDir } from './helpers.js';

const NOW = serviceTimeToEpoch('2026-06-16', '08:15') * 1000;

function vehiclePayload(overrides: Record<string, unknown> = {}) {
  const stop = (id: string, sched: number, extra: Record<string, unknown> = {}) => ({
    station: id,
    stationinfo: { id: `BE.NMBS.00${id}`, name: id, standardname: id, locationX: '4.3', locationY: '50.8' },
    time: String(sched),
    scheduledArrivalTime: String(sched),
    scheduledDepartureTime: String(sched + 60),
    delay: '0',
    canceled: '0',
    departureConnection: `http://irail.be/connections/${id}/20260616/IC3033`,
    ...extra,
  });
  return {
    vehicle: 'BE.NMBS.IC3033',
    vehicleinfo: { name: 'BE.NMBS.IC3033', shortname: 'IC 3033', number: '3033', type: 'IC' },
    stops: {
      stop: [
        stop('8814001', 1_781_590_000),
        stop('8812005', 1_781_590_600, { arrivalDelay: '120', departureDelay: '180' }),
        stop('8821006', 1_781_592_000, { arrivalCanceled: '1', departureCanceled: '1' }),
      ],
    },
    ...overrides,
  };
}

describe('iRail parsing', () => {
  it('formats service dates the way the vehicle and composition endpoints expect', () => {
    expect(irailDate('2026-06-16')).toBe('160626');
  });

  it('reads liveboard departures, accepts a single object and drops buses', () => {
    const one = parseLiveboard({
      departures: { departure: { vehicle: 'BE.NMBS.IC3033', time: '1781590000', vehicleinfo: { type: 'IC' } } },
    });
    expect(one).toEqual([{ vehicle: 'IC3033', type: 'IC', time: 1_781_590_000, canceled: false }]);
    const bus = parseLiveboard({
      departures: { departure: [{ vehicle: 'BE.NMBS.BUS1234', time: '1781590000', vehicleinfo: { type: 'BUS' } }] },
    });
    expect(bus).toEqual([]);
  });

  it('reads a vehicle with per-stop delays, cancellations and the service date', () => {
    const parsed = parseVehicle(vehiclePayload())!;
    expect(parsed).toMatchObject({ vehicle: 'IC3033', category: 'IC', label: 'IC 3033', serviceDate: '2026-06-16' });
    expect(parsed.stops[1]).toMatchObject({ arrDelay: 120, depDelay: 180 });
    expect(parsed.stops[2]).toMatchObject({ arrCanceled: true, depCanceled: true });

    const trip = tripFromVehicle(parsed, NOW);
    expect(trip.id).toBe('IC3033_20260616');
    expect(trip.stops[2]!.skipped).toBe(true);
    expect(trip.cancelled).toBe(false);
    // Times are relative to the service date, so they survive DST like the old timetable seconds.
    expect(trip.stops[0]!.depSec).toBeGreaterThan(0);
  });

  it('rejects buses and vehicles without two usable stops', () => {
    expect(parseVehicle(vehiclePayload({ vehicleinfo: { name: 'BE.NMBS.BUS1', type: 'BUS' }, vehicle: 'BE.NMBS.BUS1' }))).toBeNull();
    expect(parseVehicle({ vehicle: 'BE.NMBS.IC1', stops: { stop: [] } })).toBeNull();
  });
});

describe('iRail client', () => {
  it('sends the User-Agent and JSON format, and backs off on 429', async () => {
    const urls: string[] = [];
    const agents: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      urls.push(url);
      agents.push(String((init?.headers as Record<string, string>)['User-Agent']));
      return new Response('', { status: 429, headers: { 'retry-after': '7' } });
    };
    let now = 0;
    const limiter = new TokenBucket(3, 5, () => now);
    const client = new IrailClient(loadConfig({ IRAIL_USER_AGENT: 'test/1 (x; y)' }), { fetch, limiter, clock: () => now });
    await expect(client.get('/v1/liveboard', { id: 'BE.NMBS.008814001' })).rejects.toBeInstanceOf(RateLimitedError);
    expect(urls[0]).toContain('format=json');
    expect(urls[0]).toContain('id=BE.NMBS.008814001');
    expect(agents[0]).toBe('test/1 (x; y)');
    expect(client.stats.rateLimited).toBe(1);
    // The whole process waits for retry-after before the next request.
    expect(limiter.tryTake(now + 6000)).toBe(false);
    now = 7001;
    expect(limiter.tryTake(now)).toBe(true);
  });
});

describe('iRail feed', () => {
  function feedWith(dataDir = tempDataDir(), persist = false) {
    const requests: string[] = [];
    const inner = fixtureFetch(loadFixture(FIXTURE), () => NOW);
    const fetch: FetchLike = (url, init) => {
      requests.push(new URL(url).pathname);
      return inner(url, init);
    };
    const client = new IrailClient(loadConfig({}), { fetch, limiter: null, clock: () => NOW });
    const feed = new IrailFeed({ client, mode: 'fixture', clock: () => NOW, dataDir, log: () => undefined, persist });
    return { feed, requests };
  }

  it('discovers trains on liveboards, then fetches each vehicle once, one request per step', async () => {
    const { feed, requests } = feedWith();
    await feed.loadStations();
    expect(requests).toEqual(['/v1/stations']);
    for (let i = 0; i < 40; i += 1) await feed.step();
    const liveboards = requests.filter((path) => path === '/v1/liveboard').length;
    const vehicles = requests.filter((path) => path === '/v1/vehicle').length;
    // Five stations, each read once within its 60 s revisit window.
    expect(liveboards).toBe(5);
    expect(vehicles).toBeGreaterThanOrEqual(5);
    const ids = feed.tripsFor('2026-06-16').map((trip) => trip.id);
    expect(ids).toEqual(expect.arrayContaining(['IC3033_20260616', 'IC3521_20260616', 'S103_20260616']));
    expect(feed.status()).toMatchObject({ stations: 5, stale: false, requestsPerSec: 0 });
  });

  it('saves stations and trips in live mode and restores them without a request', async () => {
    const dataDir = tempDataDir();
    const first = feedWith(dataDir, true);
    await first.feed.loadStations();
    await first.feed.warmUp();
    first.feed.save();

    const second = feedWith(dataDir, true);
    await second.feed.loadStations();
    expect(second.requests).toEqual([]);
    expect(second.feed.schedule.tripsById.has('IC3033_20260616')).toBe(true);
  });
});
