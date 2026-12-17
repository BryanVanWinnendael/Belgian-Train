export type TrainState = 'AT_STATION' | 'MOVING' | 'CANCELLED';
/** live = NMBS GTFS-RT (+ iRail extras); fixture = offline iRail-format fixture (tests, e2e, demos). */
export type FeedMode = 'live' | 'fixture';

export interface Station {
  /** iRail station id, e.g. BE.NMBS.008814001. */
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** Stop count of the known trips, used for station marker size. */
  importance?: number;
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
}

/** Body shape of one unit: locomotive, cab car with its nose towards the head/tail, or coach. */
export type UnitKind = 'loco' | 'cabFront' | 'cabRear' | 'coach';

/** Kinds for a train whose unit types are unknown: a cab at each end, coaches between. */
export function endCabKinds(count: number): UnitKind[] {
  return Array.from({ length: count }, (_, i) => (i === 0 ? 'cabFront' : i === count - 1 ? 'cabRear' : 'coach'));
}

export interface CompositionSummary {
  /** Length of each unit in metres, in the order returned by iRail. */
  units: number[];
  /** Shape of each unit, aligned with `units`. Missing: cabs at both ends. */
  kinds?: UnitKind[];
  /** iRail source ("IDA", "ITR", …) or "estimated". */
  source: string;
  carCount: number;
  totalLengthM: number;
  /** Material families, e.g. AM08M, for the detail panel. */
  materials?: string[];
  /** Number of composition segments; >1 for trains that split/join. */
  segments?: number;
  /** Indexes of the units with first-class seats (iRail compositions only). */
  firstClass?: number[];
  /** Seats and facilities per unit, aligned with `units`. Only in train detail, not the live feed. */
  cars?: Car[];
}

/** One unit's seats and facilities as iRail reports them. */
export interface Car {
  /** e.g. M7BDXH; empty when iRail does not name the type. */
  material?: string;
  first: number;
  second: number;
  toilet?: boolean;
  airco?: boolean;
  bike?: boolean;
  wheelchair?: boolean;
  outlets?: boolean;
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
  /** Stable per-trip geometry id: iRail vehicle plus service date, e.g. IC2811_20261205. */
  tripId: string;
  /** Head distance along the whole trip polyline at segment departure/arrival. */
  s0Meters: number;
  s1Meters: number;
  depMs: number;
  arrMs: number;
  composition?: CompositionSummary | null;
  atStopId: string | null;
  nextStopId: string | null;
  speedKmh: number;
  updatedMs: number;
  serviceDate: string;
  /** Head position in WGS84, already computed by the server so the map needs no geometry per train. */
  lon?: number;
  lat?: number;
  bearing?: number;
  /** Changes when the trip's stops or platforms do; the client then re-fetches its geometry. */
  routeVersion?: number;
}

export interface TripSection {
  startM: number;
  endM: number;
  approximate: boolean;
  fromStopId: string;
  toStopId: string;
}

export interface TripGeometry extends SegmentGeometry {
  tripId: string;
  sections: TripSection[];
}

export interface StopDetail {
  stopId: string;
  name: string;
  schedArrSec: number;
  schedDepSec: number;
  predArrSec: number;
  predDepSec: number;
  skipped: boolean;
  /** SNCB's occupancy forecast when leaving this stop; missing when unknown. */
  occupancy?: 'low' | 'medium' | 'high';
  /** Missing when unknown; platformChanged when it differs from the timetable. */
  platform?: string;
  platformChanged?: boolean;
}

export interface TrainDetail extends TrainView {
  stops: StopDetail[];
  /** First stop in `stops` when the server returned a window instead of the full list. */
  stopOffset?: number;
  /** Disturbances whose title names stations on this route (a heuristic: iRail does not link them). */
  disturbances?: Disturbance[];
}

/** GET /api/stations/{id}/departures: one row of the station's departure board. */
export interface StationDeparture {
  tripId: string;
  label: string;
  category: string;
  headsign: string;
  /** Scheduled departure; the expected one is timeMs + delaySec. */
  timeMs: number;
  delaySec: number;
  /** Whole train cancelled, or this stop skipped. */
  cancelled: boolean;
  /** Missing when iRail does not know it yet. */
  platform?: string;
  platformChanged?: boolean;
}

/** iRail /v1/disturbances item: unplanned disturbance or planned works. */
export interface Disturbance {
  id: string;
  title: string;
  description: string;
  type: 'disturbance' | 'planned' | string;
  link?: string;
  timestampMs: number;
}

/** Client → server: which part of the map is being watched (at most once per second). */
export interface ViewportMessage {
  type: 'viewport';
  bounds: [number, number, number, number];
  zoom: number;
  pitch: number;
}

export interface HealthPercentiles {
  p50: number;
  p95: number;
  p99: number;
  max: number;
  count: number;
}

export interface HealthPerf {
  uptimeMs: number;
  phases: Record<string, number>;
  eventLoop: { p99Ms: number; maxMs: number; longTasks: number };
  tick: HealthPercentiles;
  ws: {
    snapshotRawBytes: number;
    snapshotGzipBytes: number;
    lastRawBytes: number;
    lastGzipBytes: number;
    snapshots: number;
    diffs: number;
  };
  rest: Record<string, HealthPercentiles>;
}

export interface IrailStatus {
  /** Configured request budget, capped at iRail's documented 3 requests/s. */
  requestsPerSec: number;
  stations: number;
  /** Trips known for today/yesterday, running or not. */
  trips: number;
  /** Seconds since the oldest running train was refreshed; lower is more accurate. */
  oldestRunningAgeSec: number | null;
  /** Seconds for one full pass over every station liveboard at the current rate. */
  discoveryCycleSec: number | null;
  lastFetchMs: number | null;
  ageSec: number | null;
  stale: boolean;
  errors: number;
  rateLimited: number;
}

/** The Go server's NMBS GTFS + GTFS-RT feed. */
export interface FeedStatus {
  stations: number;
  /** Trips from 30 min ago to 3 h ahead. */
  trips: number;
  /** Seconds since NMBS generated the real-time data on the map; null offline or before the first poll. */
  ageSec: number | null;
  lastFetchMs: number | null;
  /** Current GTFS-RT poll interval: short while someone watches, long when nobody does. */
  pollSec: number;
  stale: boolean;
  errors: number;
}

export interface Health {
  mode: FeedMode;
  feed: FeedStatus;
  activeTrains: number;
  nowMs: number;
  ready?: boolean;
  progress?: string;
  perf?: HealthPerf;
}
