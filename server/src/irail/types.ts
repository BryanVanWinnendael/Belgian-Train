import type { Station } from '@belgiantrain/shared';

export interface TripStop {
  /** iRail station id. */
  stopId: string;
  /** Scheduled times in seconds since the service date base (see serviceSecondsToEpoch). */
  arrSec: number;
  depSec: number;
  /** Delays reported by iRail for this stop, in seconds. */
  arrDelaySec: number;
  depDelaySec: number;
  /** Cancelled stop: the train does not call here. */
  skipped: boolean;
}

export interface Trip {
  /** Vehicle plus service date, e.g. IC2811_20261205. */
  id: string;
  /** iRail vehicle id without the BE.NMBS. prefix, e.g. IC2811. */
  vehicle: string;
  category: string;
  /** Display label, e.g. "IC 2811". */
  label: string;
  headsign: string;
  /** Brussels date (YYYY-MM-DD) of the first departure. */
  serviceDate: string;
  stops: TripStop[];
  cancelled: boolean;
  /** When the vehicle endpoint was last read for this trip. */
  fetchedAtMs: number;
}

export interface Schedule {
  stations: Map<string, Station>;
  tripsById: Map<string, Trip>;
}
