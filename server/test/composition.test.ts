import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TrainView } from '@belgiantrain/shared';
import { loadConfig } from '../src/config.js';
import { IRAIL_MAX_RPS, TokenBucket } from '../src/irail/limiter.js';
import { irailTrainId, parseComposition, unitKinds } from '../src/composition/parse.js';
import { CompositionService } from '../src/composition/service.js';

const FIXTURE = {
  version: '1.4',
  composition: {
    segments: {
      number: '1',
      segment: [
        {
          id: '0',
          origin: { name: 'Brussel-Zuid' },
          destination: { name: 'Antwerpen-Centraal' },
          composition: {
            source: 'IDA',
            units: {
              number: '3',
              unit: [
                { lengthInMeter: '26', materialType: { parent_type: 'AM08M' }, tractionType: 'EMU' },
                { lengthInMeter: '26', materialType: { parent_type: 'AM08M' }, tractionType: 'EMU' },
                { lengthInMeter: '26', materialType: { parent_type: 'AM08M' }, tractionType: 'EMU' },
              ],
            },
          },
        },
      ],
    },
  },
};

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function train(overrides: Partial<TrainView> = {}): TrainView {
  return {
    id: 'IC3033',
    label: 'IC 3033',
    category: 'IC',
    headsign: 'Antwerpen-Centraal',
    state: 'MOVING',
    delaySec: 0,
    cancelled: false,
    segment: null,
    tripId: 'IC3033',
    s0Meters: 0,
    s1Meters: 1000,
    depMs: 1_000_000,
    arrMs: 2_000_000,
    atStopId: null,
    nextStopId: 'ANT',
    speedKmh: 70,
    updatedMs: 0,
    serviceDate: '2026-06-16',
    ...overrides,
  };
}

describe('iRail composition parsing', () => {
  it('parses the documented 3-unit response', () => {
    const parsed = parseComposition(FIXTURE);
    expect(parsed).not.toBeNull();
    expect(parsed!.source).toBe('IDA');
    expect(parsed!.units).toHaveLength(3);
    expect(parsed!.totalLengthM).toBe(78);
    expect(parsed!.units[0]!.parentType).toBe('AM08M');
  });

  it('handles a multi-segment response and uses the first segment', () => {
    const multi = structuredClone(FIXTURE);
    const segments = multi.composition.segments.segment as Array<Record<string, unknown>>;
    segments.push({ ...segments[0], id: '1' });
    const parsed = parseComposition(multi, 20);
    expect(parsed!.segments).toHaveLength(2);
    expect(parsed!.units).toHaveLength(3);
  });

  it('uses the default length for a unit without one', () => {
    const missing = structuredClone(FIXTURE);
    const units = (missing.composition.segments.segment[0]!.composition.units as { unit: Array<Record<string, unknown>> });
    delete units.unit[1]!.lengthInMeter;
    const parsed = parseComposition(missing, 24);
    // Known material family → typical length; unknown family → the default.
    expect(parsed!.units[1]!.lengthM).toBe(27.1);
    const unknown = structuredClone(missing);
    const unknownUnits = unknown.composition.segments.segment[0]!.composition.units as { unit: Array<Record<string, unknown>> };
    unknownUnits.unit[1]!.materialType = { parent_type: 'XYZ' };
    expect(parseComposition(unknown, 24)!.units[1]!.lengthM).toBe(24);
  });

  it('treats lengthInMeter "0" as unknown and derives unit kinds (live IC1835 shape)', () => {
    const unit = (parent: string, sub: string) => ({ lengthInMeter: '0', materialType: { parent_type: parent, sub_type: sub } });
    const live = structuredClone(FIXTURE);
    live.composition.segments.segment[0]!.composition.units = {
      number: '5',
      unit: [unit('M6', 'BXCT'), unit('M6', 'BU'), unit('M6', 'AU'), unit('M6', 'BU'), unit('HLE18', '')],
    } as never;
    const parsed = parseComposition(live)!;
    expect(parsed.units.map((u) => u.lengthM)).toEqual([26.8, 26.8, 26.8, 26.8, 19]);
    expect(unitKinds(parsed.units)).toEqual(['cabFront', 'coach', 'coach', 'coach', 'loco']);
  });

  const units = (parentType: string, subTypes: string[]) =>
    subTypes.map((subType) => ({
      lengthM: 27,
      parentType,
      subType,
      tractionType: '',
      tractionPosition: null,
      materialNumber: '',
      materialSubTypeName: '',
    }));

  it('puts cabs at both ends of every coupled multiple-unit set, listed in either direction', () => {
    // Live shapes: IC3419 (c,b,a,a,b,c), IC2317 (c,b,a,a,b,c,c,b,a), IC3240 (c,b,a).
    const ends = ['cabFront', 'coach', 'cabRear'];
    expect(unitKinds(units('AM08M', ['c', 'b', 'a', 'a', 'b', 'c']))).toEqual([...ends, ...ends]);
    expect(unitKinds(units('AM80M', ['c', 'b', 'a', 'a', 'b', 'c', 'c', 'b', 'a']))).toEqual([...ends, ...ends, ...ends]);
    expect(unitKinds(units('AM08M', ['a', 'b', 'c', 'a', 'b', 'c']))).toEqual([...ends, ...ends]);
    expect(unitKinds(units('AM62', ['a', 'b', 'b', 'a']))).toEqual(['cabFront', 'cabRear', 'cabFront', 'cabRear']);
    expect(unitKinds(units('AM08M', ['', '', '']))).toEqual(ends);
    expect(unitKinds(units('', ['a', 'b', 'c', 'a']))).toEqual(['cabFront', 'coach', 'coach', 'cabRear']);
  });

  it('points control-car noses outward when two hauled rakes couple cab to cab', () => {
    // Live IC1541: two M7 rakes, BDXH and BXH meet in the middle.
    const m7 = units('M7', ['BMX', 'BDH', 'ABUH', 'BDXH', 'BXH', 'ABUH', 'BUH', 'BMX']);
    expect(unitKinds(m7)).toEqual(['cabFront', 'coach', 'coach', 'cabRear', 'cabFront', 'coach', 'coach', 'cabRear']);
  });

  it('maps train labels to iRail ids and rejects nonsense', () => {
    expect(irailTrainId('IC 3033')).toBe('IC3033');
    expect(irailTrainId('BE.NMBS.IC3033')).toBe('IC3033');
    expect(irailTrainId('S 103')).toBe('S103');
    expect(irailTrainId('IC-3033')).toBeNull();
    expect(irailTrainId('')).toBeNull();
  });
});

describe('global token bucket', () => {
  it('never exceeds the configured rate after the burst', () => {
    const bucket = new TokenBucket(1.5, 3);
    let taken = 0;
    for (let ms = 0; ms <= 10_000; ms += 1) if (bucket.tryTake(ms)) taken += 1;
    // Burst capacity plus ten seconds at 1.5/s, with at most one token of rounding.
    expect(taken).toBeLessThanOrEqual(18);
    expect(taken).toBeGreaterThanOrEqual(17);
  });

  it('honours 429 backoff', () => {
    let now = 0;
    const bucket = new TokenBucket(10, 10, () => now);
    bucket.penalize(5000, now);
    expect(bucket.tryTake(now + 1000)).toBe(false);
    now = 5001;
    expect(bucket.tryTake(now)).toBe(true);
  });

  it('clamps the configured rate to the documented iRail maximum', () => {
    expect(loadConfig({ IRAIL_MAX_RPS: '50' }).iRailMaxRps).toBe(IRAIL_MAX_RPS);
    expect(loadConfig({ IRAIL_MAX_RPS: '0' }).iRailMaxRps).toBe(0.1);
    expect(loadConfig({}).iRailMaxRps).toBe(2);
  });
});

describe('composition service', () => {
  it('fetches a viewport train once and caches it until the TTL expires', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      expect(request.url).toContain('/v1/composition');
      expect(request.url).toContain('id=IC3033');
      expect(request.url).toContain('date=160626');
      expect(request.headers['user-agent']).toContain('belgiantrain/');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(FIXTURE));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    let now = 1_000_000;
    const config = {
      ...loadConfig({
        IRAIL_BASE_URL: `http://127.0.0.1:${port}`,
        IRAIL_MAX_RPS: '3',
        COMPOSITION_ENABLED: 'true',
        COMPOSITION_TTL_RUNNING_MIN: '2',
      }),
      dataDir: mkdtempSync(join(tmpdir(), 'belgiantrain-composition-')),
    };
    const service = new CompositionService(config, () => undefined, () => now);
    const view = train();

    service.prioritise([view], 15, now);
    service.prioritise([view], 15, now); // in-flight dedupe
    for (let i = 0; i < 100 && service.summaryFor(view, now).source === 'estimated'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(requests).toBe(1);
    const summary = service.summaryFor(view, now);
    expect(summary.source).toBe('IDA');
    expect(summary.carCount).toBe(3);
    expect(summary.totalLengthM).toBe(78);

    now += 3 * 60_000;
    expect(service.summaryFor(view, now).source).toBe('estimated');
  });

  it('never calls iRail when the kill switch is off', async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end(JSON.stringify(FIXTURE));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const config = {
      ...loadConfig({
        IRAIL_BASE_URL: `http://127.0.0.1:${port}`,
        COMPOSITION_ENABLED: 'false',
      }),
      dataDir: mkdtempSync(join(tmpdir(), 'belgiantrain-composition-')),
    };
    const service = new CompositionService(config);
    service.prioritise([train()], 15, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toBe(0);
    expect(service.summaryFor(train(), Date.now()).source).toBe('estimated');
  });
});
