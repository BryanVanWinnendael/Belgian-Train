import { gtfsSecondsToEpoch, positionAt, relevantServiceDates, type TrainView } from '@belgiantrain/shared';
import type { Config } from '../config.js';
import type { GeometryService } from '../geometry/service.js';
import type { ParsedTrip, Schedule } from '../gtfs/types.js';

export interface PredStop {
  stopId: string;
  predArrSec: number;
  predDepSec: number;
  skipped: boolean;
  /** Shape distance in metres, copied from GTFS so geometry can cut the shape at each stop. */
  shapeDist: number | null;
}

export interface Prediction {
  stops: PredStop[];
  cancelled: boolean;
  delaySec: number;
  /** Departure delay in GTFS-relative seconds, aligned with stops. */
  delaysSec: number[];
}

export function scheduledPrediction(trip: ParsedTrip): Prediction {
  return {
    stops: trip.stops.map((stop) => ({
      stopId: stop.stopId,
      predArrSec: stop.arrSec,
      predDepSec: stop.depSec,
      skipped: false,
      shapeDist: stop.shapeDist,
    })),
    cancelled: false,
    delaySec: 0,
    delaysSec: trip.stops.map(() => 0),
  };
}

export interface Tick {
  trains: TrainView[];
  upsert: TrainView[];
  remove: string[];
}

export class Engine {
  private readonly previous = new Map<string, string>();
  private lastTrains: TrainView[] = [];

  constructor(
    private readonly config: Config,
    private readonly getSchedule: () => Schedule,
    private readonly geometry: GeometryService,
    private readonly getActiveTrips: (serviceDate: string) => ParsedTrip[],
    private readonly predict: (trip: ParsedTrip, serviceDate: string) => Prediction = scheduledPrediction,
  ) {}

  tick(nowMs: number): Tick {
    const views = this.snapshot(nowMs);
    const byId = new Map(views.map((view) => [view.id, view]));
    // updatedMs changes on every tick; it is not a state change worth broadcasting.
    const key = (view: TrainView): string => JSON.stringify({ ...view, updatedMs: 0 });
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
      for (const trip of this.getActiveTrips(serviceDate)) {
        const view = this.viewFor(trip, serviceDate, nowMs);
        if (view) views.push(view);
      }
    }
    this.lastTrains = views;
    return views;
  }

  get activeCount(): number {
    return this.lastTrains.length;
  }

  private viewFor(trip: ParsedTrip, serviceDate: string, nowMs: number): TrainView | null {
    const prediction = this.predict(trip, serviceDate);
    const base = this.baseView(trip, serviceDate, prediction, nowMs);
    if (prediction.cancelled) return { ...base, state: 'CANCELLED' };

    const toMs = (gtfsSec: number): number => gtfsSecondsToEpoch(serviceDate, gtfsSec) * 1000;
    const stops = prediction.stops.filter((stop) => !stop.skipped);
    if (stops.length === 0) return null;
    const first = stops[0]!;
    const last = stops[stops.length - 1]!;
    const firstDepMs = toMs(first.predDepSec);
    const lastArrMs = toMs(last.predArrSec);
    base.nextStopId = stops.find((stop) => toMs(stop.predArrSec) > nowMs)?.stopId ?? last.stopId;

    if (nowMs < firstDepMs) {
      if (nowMs < firstDepMs - this.config.preDepartureMinutes * 60_000) return null;
      return { ...base, state: 'AT_STATION', atStopId: first.stopId, delaySec: Math.round(prediction.delaysSec[0] ?? 0) };
    }
    if (nowMs > lastArrMs) return null;

    for (let i = 0; i < stops.length; i += 1) {
      const stop = stops[i]!;
      if (nowMs >= toMs(stop.predArrSec) && nowMs <= toMs(stop.predDepSec)) {
        return {
          ...base,
          state: 'AT_STATION',
          atStopId: stop.stopId,
          delaySec: Math.round(prediction.delaysSec[i] ?? 0),
        };
      }
      const next = stops[i + 1];
      if (!next || nowMs >= toMs(next.predArrSec)) continue;
      if (nowMs <= toMs(stop.predDepSec)) continue;
      const depMs = toMs(stop.predDepSec);
      const arrMs = toMs(next.predArrSec);
      if (arrMs <= depMs) continue;
      const geometry = this.geometry.get(
        stop.stopId,
        next.stopId,
        trip.shapeId,
        stop.shapeDist,
        next.shapeDist,
      );
      const segment = {
        fromStopId: stop.stopId,
        toStopId: next.stopId,
        depMs,
        arrMs,
        geomId: geometry.id,
        approximate: geometry.approximate,
        lengthM: geometry.lengthM,
        shapeId: trip.shapeId,
        fromDist: stop.shapeDist,
        toDist: next.shapeDist,
      };
      const estimated = positionAt(segment, geometry, nowMs, this.config.maxSpeedKmh);
      return {
        ...base,
        segment,
        delaySec: Math.round(prediction.delaysSec[i] ?? 0),
        speedKmh: Math.round(estimated?.speedKmh ?? 0),
      };
    }
    return null;
  }

  private baseView(trip: ParsedTrip, serviceDate: string, prediction: Prediction, nowMs: number): TrainView {
    return {
      id: trip.id,
      label: trip.label,
      category: trip.category,
      headsign: trip.headsign,
      state: 'MOVING',
      delaySec: prediction.delaySec,
      cancelled: prediction.cancelled,
      segment: null,
      atStopId: null,
      nextStopId: null,
      speedKmh: 0,
      updatedMs: nowMs,
      serviceDate,
    };
  }

  /** Full station list with predicted times for the detail panel, or null when the trip is not running. */
  detail(tripId: string, serviceDate: string, nowMs: number) {
    const schedule = this.getSchedule();
    const trip = schedule.tripsById.get(tripId);
    if (!trip) return null;
    const prediction = this.predict(trip, serviceDate);
    const view = this.viewFor(trip, serviceDate, nowMs);
    if (!view) return null;
    return {
      ...view,
      stops: trip.stops.map((stop, index) => {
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
      }),
    };
  }
}
