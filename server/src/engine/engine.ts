import {
  positionAt,
  relevantServiceDates,
  serviceSecondsToEpoch,
  type CompositionSummary,
  type TrainView,
} from '@belgiantrain/shared';
import type { Config } from '../config.js';
import type { GeometryService } from '../geometry/service.js';
import type { Schedule, Trip } from '../irail/types.js';

export interface CompositionProvider {
  summaryFor(train: TrainView, nowMs: number): CompositionSummary;
}

export interface PredStop {
  stopId: string;
  predArrSec: number;
  predDepSec: number;
  skipped: boolean;
}

export interface Prediction {
  stops: PredStop[];
  cancelled: boolean;
  delaySec: number;
  /** Delay shown at each stop (departure delay; arrival delay at the terminus). */
  delaysSec: number[];
}

const predictions = new WeakMap<Trip, Prediction>();

/**
 * Predicted times = scheduled + iRail's reported delay. A train never leaves before it
 * arrives, so a larger arrival delay pushes the departure too. Trips are replaced (not
 * mutated) on every refresh, so caching per trip object is safe.
 */
export function tripPrediction(trip: Trip): Prediction {
  const cached = predictions.get(trip);
  if (cached) return cached;
  const last = trip.stops.length - 1;
  const stops = trip.stops.map((stop) => {
    const predArrSec = stop.arrSec + stop.arrDelaySec;
    return {
      stopId: stop.stopId,
      predArrSec,
      predDepSec: Math.max(predArrSec, stop.depSec + stop.depDelaySec),
      skipped: stop.skipped,
    };
  });
  const delaysSec = trip.stops.map((stop, index) => (index === last ? stop.arrDelaySec : stop.depDelaySec));
  const prediction: Prediction = {
    stops,
    cancelled: trip.cancelled,
    delaySec: Math.round(delaysSec.find((delay) => delay !== 0) ?? 0),
    delaysSec,
  };
  predictions.set(trip, prediction);
  return prediction;
}

export interface Tick {
  trains: TrainView[];
  upsert: TrainView[];
  remove: string[];
}

/** Prefilter slack: a train this late (or early) is still considered for display. */
const MAX_DELAY_SEC = 6 * 3600;
const MAX_EARLY_SEC = 3600;

export class Engine {
  private readonly previous = new Map<string, string>();
  private lastTrains: TrainView[] = [];

  constructor(
    private readonly config: Config,
    private readonly getSchedule: () => Schedule,
    private readonly geometry: GeometryService,
    private readonly getActiveTrips: (serviceDate: string) => Trip[],
    private readonly compositions?: CompositionProvider,
  ) {}

  tick(nowMs: number): Tick {
    const views = this.snapshot(nowMs);
    const byId = new Map(views.map((view) => [view.id, view]));
    // updatedMs changes on every tick; it is not a state change worth broadcasting.
    // A field list beats JSON.stringify({...view}) at 1,000 trains: no spread, no parser.
    const key = (view: TrainView): string =>
      [
        view.state,
        view.delaySec,
        view.cancelled ? 1 : 0,
        view.segment?.geomId ?? '',
        view.segment?.depMs ?? 0,
        view.segment?.arrMs ?? 0,
        view.s0Meters,
        view.s1Meters,
        view.atStopId ?? '',
        view.nextStopId ?? '',
        view.speedKmh,
        view.composition?.source ?? '',
        view.composition?.carCount ?? 0,
        view.composition?.totalLengthM ?? 0,
        // Head lon/lat/bearing are streamed separately every tick; including them here
        // would turn every train into a state change every second.
      ].join('|');
    const upsert = views.filter((view) => this.previous.get(view.id) !== key(view));
    const remove = [...this.previous.keys()].filter((id) => !byId.has(id));
    this.previous.clear();
    for (const view of views) this.previous.set(view.id, key(view));
    return { trains: views, upsert, remove };
  }

  /** Current views without touching the diff baseline, for new socket clients. */
  snapshot(nowMs: number): TrainView[] {
    const views: TrainView[] = [];
    for (const serviceDate of relevantServiceDates(nowMs)) {
      // Most of the day's trips are not running; skip them before building a prediction.
      // The slack covers pre-departure display and large delays.
      const nowSec = nowMs / 1000 - serviceSecondsToEpoch(serviceDate, 0);
      const earliest = nowSec - MAX_DELAY_SEC;
      const latest = nowSec + this.config.preDepartureMinutes * 60 + MAX_EARLY_SEC;
      for (const trip of this.getActiveTrips(serviceDate)) {
        const first = trip.stops[0];
        const last = trip.stops[trip.stops.length - 1];
        if (!first || !last || first.depSec > latest || last.arrSec < earliest) continue;
        const view = this.viewFor(trip, nowMs);
        if (view) {
          views.push(this.compositions ? { ...view, composition: this.compositions.summaryFor(view, nowMs) } : view);
        }
      }
    }
    this.lastTrains = views;
    return views;
  }

  get activeCount(): number {
    return this.lastTrains.length;
  }

  /** Views from the latest tick or snapshot; at most one second old. */
  get current(): readonly TrainView[] {
    return this.lastTrains;
  }

  private viewFor(trip: Trip, nowMs: number): TrainView | null {
    const serviceDate = trip.serviceDate;
    const prediction = tripPrediction(trip);
    const base = this.baseView(trip, prediction, nowMs);
    if (prediction.cancelled) return { ...base, state: 'CANCELLED' };

    const toMs = (sec: number): number => serviceSecondsToEpoch(serviceDate, sec) * 1000;
    const stops = prediction.stops.filter((stop) => !stop.skipped);
    if (stops.length === 0) return null;
    const first = stops[0]!;
    const last = stops[stops.length - 1]!;
    const firstDepMs = toMs(first.predDepSec);
    const lastArrMs = toMs(last.predArrSec);
    base.nextStopId = stops.find((stop) => toMs(stop.predArrSec) > nowMs)?.stopId ?? last.stopId;
    base.depMs = firstDepMs;
    base.arrMs = lastArrMs;

    const distanceAt = (stopId: string): number => {
      const index = trip.stops.findIndex((stop) => stop.stopId === stopId);
      return this.geometry.tripDistanceAtStop(trip.id, index < 0 ? 0 : index);
    };
    const delayAt = (stopId: string): number => {
      const index = trip.stops.findIndex((stop) => stop.stopId === stopId);
      return Math.round(prediction.delaysSec[index < 0 ? 0 : index] ?? 0);
    };

    if (nowMs < firstDepMs) {
      if (nowMs < firstDepMs - this.config.preDepartureMinutes * 60_000) return null;
      const s = distanceAt(first.stopId);
      const station = this.getSchedule().stations.get(first.stopId);
      return {
        ...base,
        state: 'AT_STATION',
        atStopId: first.stopId,
        s0Meters: s,
        s1Meters: s,
        delaySec: delayAt(first.stopId),
        lon: station?.lon,
        lat: station?.lat,
        bearing: 0,
      };
    }
    if (nowMs > lastArrMs) return null;

    for (let i = 0; i < stops.length; i += 1) {
      const stop = stops[i]!;
      if (nowMs >= toMs(stop.predArrSec) && nowMs <= toMs(stop.predDepSec)) {
        const s = distanceAt(stop.stopId);
        const station = this.getSchedule().stations.get(stop.stopId);
        return {
          ...base,
          state: 'AT_STATION',
          atStopId: stop.stopId,
          s0Meters: s,
          s1Meters: s,
          delaySec: delayAt(stop.stopId),
          lon: station?.lon,
          lat: station?.lat,
          bearing: 0,
        };
      }
      const next = stops[i + 1];
      if (!next || nowMs >= toMs(next.predArrSec)) continue;
      if (nowMs <= toMs(stop.predDepSec)) continue;
      const depMs = toMs(stop.predDepSec);
      const arrMs = toMs(next.predArrSec);
      if (arrMs <= depMs) continue;
      const geometry = this.geometry.get(stop.stopId, next.stopId);
      const segment = {
        fromStopId: stop.stopId,
        toStopId: next.stopId,
        depMs,
        arrMs,
        geomId: geometry.id,
        approximate: geometry.approximate,
        lengthM: geometry.lengthM,
      };
      const estimated = positionAt(segment, geometry, nowMs, this.config.maxSpeedKmh);
      return {
        ...base,
        segment,
        depMs,
        arrMs,
        s0Meters: distanceAt(stop.stopId),
        s1Meters: distanceAt(next.stopId),
        delaySec: delayAt(stop.stopId),
        speedKmh: Math.round(estimated?.speedKmh ?? 0),
        lon: estimated?.point.lon,
        lat: estimated?.point.lat,
        bearing: estimated?.bearing ?? 0,
      };
    }
    return null;
  }

  private baseView(trip: Trip, prediction: Prediction, nowMs: number): TrainView {
    return {
      id: trip.id,
      label: trip.label,
      category: trip.category,
      headsign: trip.headsign,
      state: 'MOVING',
      delaySec: prediction.delaySec,
      cancelled: prediction.cancelled,
      segment: null,
      tripId: trip.id,
      s0Meters: 0,
      s1Meters: 0,
      depMs: 0,
      arrMs: 0,
      atStopId: null,
      nextStopId: null,
      speedKmh: 0,
      updatedMs: nowMs,
      serviceDate: trip.serviceDate,
    };
  }

  /**
   * Station list with predicted times for the detail panel, or null when the trip is not running.
   * `window` returns the next stops plus three past ones, which keeps the click response small.
   */
  detail(tripId: string, nowMs: number, options: { window?: boolean } = {}) {
    const schedule = this.getSchedule();
    const trip = schedule.tripsById.get(tripId);
    if (!trip) return null;
    const prediction = tripPrediction(trip);
    const view = this.viewFor(trip, nowMs);
    if (!view) return null;
    const stops = trip.stops.map((stop, index) => {
      const pred = prediction.stops[index];
      return {
        stopId: stop.stopId,
        name: schedule.stations.get(stop.stopId)?.name ?? stop.stopId,
        schedArrSec: stop.arrSec,
        schedDepSec: stop.depSec,
        predArrSec: pred?.predArrSec ?? stop.arrSec,
        predDepSec: pred?.predDepSec ?? stop.depSec,
        skipped: pred?.skipped ?? false,
      };
    });
    if (!options.window) return { ...view, stops };
    const nextIndex = stops.findIndex((stop) => stop.stopId === view.nextStopId);
    const atIndex = stops.findIndex((stop) => stop.stopId === view.atStopId);
    const focus = nextIndex >= 0 ? nextIndex : atIndex >= 0 ? atIndex : 0;
    const offset = Math.max(0, focus - 3);
    return { ...view, stops: stops.slice(offset), stopOffset: offset };
  }
}
