export type TrainState = 'AT_STATION' | 'MOVING' | 'CANCELLED';
export type FeedMode = 'live' | 'mock' | 'schedule-only';

export interface Station {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

export interface GeoPoint {
  lon: number;
  lat: number;
}

export interface SegmentGeometry {
  id: string;
  points: GeoPoint[];
  cumulativeM: number[];
  lengthM: number;
  approximate: boolean;
}

export interface TrainSegment {
  fromStopId: string;
  toStopId: string;
  depMs: number;
  arrMs: number;
  geomId: string;
  approximate: boolean;
  lengthM: number;
  /** GTFS shape and stop distances, so the browser can request the exact same geometry. */
  shapeId?: string | null;
  fromDist?: number | null;
  toDist?: number | null;
}

export interface TrainView {
  id: string;
  label: string;
  category: string;
  headsign: string;
  state: TrainState;
  delaySec: number;
  cancelled: boolean;
  segment: TrainSegment | null;
  atStopId: string | null;
  nextStopId: string | null;
  speedKmh: number;
  updatedMs: number;
  serviceDate: string;
}

export interface StopDetail {
  stopId: string;
  name: string;
  schedArrSec: number;
  schedDepSec: number;
  predArrSec: number;
  predDepSec: number;
  skipped: boolean;
}

export interface TrainDetail extends TrainView {
  stops: StopDetail[];
}

export type ServerMessage =
  | { type: 'snapshot'; serverNowMs: number; mode: FeedMode; trains: TrainView[] }
  | { type: 'diff'; serverNowMs: number; upsert: TrainView[]; remove: string[] };

export interface Health {
  mode: FeedMode;
  staticFeed: { source: string; version: string | null; date: string | null; loadedAtMs: number | null };
  realtime: { lastFetchMs: number | null; ageSec: number | null; stale: boolean; unmatched: number };
  activeTrains: number;
  nowMs: number;
}
