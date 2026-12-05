import { describe, expect, it } from 'vitest';
import { serviceTimeToEpoch } from '@belgiantrain/shared';
import { tripPrediction } from '../src/engine/engine.js';
import { fixtureEngine, SHORT_IDS } from './helpers.js';

const epoch = (date: string, time: string) => serviceTimeToEpoch(date, time) * 1000;
const { BRU, BRN, ANT } = SHORT_IDS as Record<'BRU' | 'BRN' | 'ANT', string>;
const IC3033 = 'IC3033_20260616';

describe('position engine on the iRail fixture', () => {
  it('places a train on the correct segment and estimates average speed', async () => {
    const { engine } = await fixtureEngine(epoch('2026-06-16', '08:15:00'));
    const tick = engine.tick(epoch('2026-06-16', '08:15:00'));
    const train = tick.trains.find((view) => view.id === IC3033);
    expect(train).toMatchObject({ state: 'MOVING', delaySec: 0, category: 'IC', label: 'IC 3033' });
    expect(train?.segment).toMatchObject({ fromStopId: BRN, toStopId: ANT, approximate: false });
    expect(train?.speedKmh).toBeGreaterThan(0);
    expect(train?.nextStopId).toBe(ANT);
  });

  it('reports dwell at a station and hides trains outside their trip', async () => {
    const { engine } = await fixtureEngine(epoch('2026-06-16', '08:15:00'));
    const dwell = engine.tick(epoch('2026-06-16', '08:08:30')).trains.find((view) => view.id === IC3033);
    expect(dwell).toMatchObject({ state: 'AT_STATION', atStopId: BRN, speedKmh: 0 });
    // Cancelled trains stay listed (state CANCELLED) around their slot; running ones must not.
    const running = (time: string) => engine.tick(epoch('2026-06-16', time)).trains.filter((view) => !view.cancelled);
    expect(running('07:00:00')).toHaveLength(0);
    expect(running('12:00:00')).toHaveLength(0);
  });

  it('handles a trip crossing midnight using yesterday’s service date', async () => {
    const now = epoch('2026-06-17', '24:10:00');
    const { engine } = await fixtureEngine(now);
    const train = engine.tick(now).trains.find((view) => view.id === 'P7001_20260617');
    expect(train).toMatchObject({ serviceDate: '2026-06-17', state: 'MOVING', nextStopId: ANT });
    expect(train?.segment?.fromStopId).toBe(BRU);
  });

  it('shows cancelled trains and applies reported delays', async () => {
    const now = epoch('2026-06-16', '09:30:00');
    const { engine, feed } = await fixtureEngine(now);
    const trains = engine.tick(now).trains;
    expect(trains.find((view) => view.id === 'IC3521_20260616')).toMatchObject({ state: 'CANCELLED', cancelled: true });
    const s103 = feed.schedule.tripsById.get('S103_20260616')!;
    const prediction = tripPrediction(s103);
    expect(prediction.stops[1]!.predArrSec - s103.stops[1]!.arrSec).toBe(120);
    expect(prediction.delaySec).toBe(120);
  });

  it('uses a straight-line fallback without a rail graph', async () => {
    const { geometry } = await fixtureEngine(epoch('2026-06-16', '08:15:00'), { graph: false });
    expect(geometry.get(BRU, ANT)).toMatchObject({ approximate: true });
    expect(geometry.get(BRU, ANT).points).toHaveLength(2);
  });

  it('only broadcasts on state changes, not on every clock tick', async () => {
    const { engine } = await fixtureEngine(epoch('2026-06-16', '08:15:00'));
    engine.tick(epoch('2026-06-16', '08:15:00'));
    const steady = engine.tick(epoch('2026-06-16', '08:15:01'));
    expect(steady.upsert).toHaveLength(0);
    expect(steady.remove).toHaveLength(0);
    const changed = engine.tick(epoch('2026-06-16', '08:31:00'));
    expect(changed.remove).toContain(IC3033);
  });

  it('returns a full stop list for the detail panel', async () => {
    const { engine } = await fixtureEngine(epoch('2026-06-16', '08:15:00'));
    const detail = engine.detail(IC3033, epoch('2026-06-16', '08:15:00'));
    expect(detail?.stops).toHaveLength(3);
    expect(detail?.stops[1]).toMatchObject({ stopId: BRN, name: 'Brussel-Noord/Nord' });
    expect(detail?.speedKmh).toBeGreaterThan(0);
  });

  it('publishes distance along the whole trip for car placement', async () => {
    const { engine, geometry } = await fixtureEngine(epoch('2026-06-16', '08:15:00'));
    const train = engine.tick(epoch('2026-06-16', '08:15:00')).trains.find((view) => view.id === IC3033);
    expect(train).toMatchObject({ tripId: IC3033 });
    expect(train!.s1Meters).toBeGreaterThan(train!.s0Meters);
    expect(train!.depMs).toBeLessThan(train!.arrMs);
    const trip = geometry.trip(IC3033);
    expect(trip).not.toBeNull();
    expect(trip!.tripId).toBe(IC3033);
    expect(trip!.sections).toHaveLength(2);
    expect(trip!.lengthM).toBeGreaterThan(0);
    // A dwelling train keeps its head at the stop distance.
    const dwell = engine.tick(epoch('2026-06-16', '08:08:30')).trains.find((view) => view.id === IC3033);
    expect(dwell!.s0Meters).toBe(dwell!.s1Meters);
  });

  it('returns no detail once the trip has finished', async () => {
    const { engine } = await fixtureEngine(epoch('2026-06-16', '08:15:00'));
    expect(engine.detail(IC3033, epoch('2026-06-16', '09:00:00'))).toBeNull();
  });
});
