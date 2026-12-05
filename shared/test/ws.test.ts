import { describe, expect, it } from 'vitest';
import type { TrainView } from '../src/types.js';
import {
  TrainDecoder,
  TrainDictionaryBuilder,
  decodeDiff,
  decodeSnapshot,
  type CompactDiff,
  type CompactSnapshot,
} from '../src/ws.js';

function train(overrides: Partial<TrainView> = {}): TrainView {
  return {
    id: 'IC3033',
    label: 'IC 3033',
    category: 'IC',
    headsign: 'Antwerpen-Centraal',
    state: 'MOVING',
    delaySec: 60,
    cancelled: false,
    segment: {
      fromStopId: 'BRU',
      toStopId: 'BRN',
      depMs: 1_000,
      arrMs: 2_000,
      geomId: 'BRU__BRN',
      approximate: false,
      lengthM: 42_000,
    },
    tripId: 'IC3033',
    s0Meters: 100,
    s1Meters: 4_000,
    depMs: 1_000,
    arrMs: 2_000,
    composition: {
      units: [26, 26],
      source: 'IDA',
      carCount: 2,
      totalLengthM: 52,
    },
    atStopId: null,
    nextStopId: 'BRN',
    speedKmh: 120,
    updatedMs: 0,
    serviceDate: '2026-06-16',
    lon: 4.35,
    lat: 50.85,
    bearing: 45,
    ...overrides,
  };
}

describe('compact WebSocket codec', () => {
  it('round-trips a snapshot through the dictionary', () => {
    const builder = new TrainDictionaryBuilder();
    const source = train();
    const message: CompactSnapshot = {
      type: 'snapshot',
      serverNowMs: 1_000,
      mode: 'live',
      dict: builder.full(),
      trains: [builder.encode(source)],
    };
    const decoded = decodeSnapshot(message);
    expect(decoded.mode).toBe('live');
    expect(decoded.nowMs).toBe(1_000);
    expect(decoded.trains[0]).toMatchObject({
      id: 'IC3033',
      label: 'IC 3033',
      category: 'IC',
      state: 'MOVING',
      delaySec: 60,
      lon: 4.35,
      lat: 50.85,
      bearing: 45,
      serviceDate: '2026-06-16',
    });
    expect(decoded.trains[0]!.segment).toMatchObject({
      fromStopId: 'BRU',
      toStopId: 'BRN',
      approximate: false,
    });
    expect(decoded.trains[0]!.composition?.carCount).toBe(2);
  });

  it('sends only new dictionary entries in a diff and reuses earlier slots', () => {
    const builder = new TrainDictionaryBuilder();
    builder.encode(train());
    builder.delta(); // snapshot consumed everything
    const decoder = new TrainDecoder();
    decoder.applyDictionary(builder.full());

    const upsert = builder.encode(train({ id: 'S5001', tripId: 'S5001', label: 'S 5001', category: 'S' }));
    const message: CompactDiff = {
      type: 'diff',
      serverNowMs: 2_000,
      upsert: [upsert],
      remove: ['IC3033'],
      dict: builder.delta() ?? undefined,
      positions: [[builder.index('IC3033'), 4.4, 50.9, 90]],
    };
    const decoded = decodeDiff(message, decoder);
    expect(decoded.remove).toEqual(['IC3033']);
    expect(decoded.upsert[0]).toMatchObject({ id: 'S5001', label: 'S 5001', category: 'S' });
    // Reused dictionary slots still decode to the original strings.
    expect(decoded.upsert[0]!.segment?.fromStopId).toBe('BRU');
    expect(decoded.positions[0]).toEqual({ id: 'IC3033', lon: 4.4, lat: 50.9, bearing: 90 });
  });

  it('keeps the snapshot under the 100 KB gzip budget at 1,000 trains', async () => {
    const { gzipSync } = await import('node:zlib');
    const builder = new TrainDictionaryBuilder();
    const trains = Array.from({ length: 1_000 }, (_, index) =>
      builder.encode(
        train({
          id: `T${index}`,
          tripId: `T${index}`,
          label: `IC ${3000 + index}`,
          serviceDate: '2026-06-16',
          segment: {
            fromStopId: 'BRU',
            toStopId: 'BRN',
            depMs: 1_000,
            arrMs: 2_000,
            geomId: `T${index}`,
            approximate: false,
            lengthM: 42_000,
          },
        }),
      ),
    );
    const message: CompactSnapshot = {
      type: 'snapshot',
      serverNowMs: 1_000,
      mode: 'live',
      dict: builder.full(),
      trains,
    };
    const raw = Buffer.byteLength(JSON.stringify(message));
    const gzip = gzipSync(JSON.stringify(message), { level: 1 }).length;
    expect(gzip).toBeLessThan(100 * 1024);
    // The dictionary is the win: the raw snapshot is much larger than the gzip payload.
    expect(raw).toBeGreaterThan(gzip);
  });
});
