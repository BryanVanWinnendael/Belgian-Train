import type { Station } from '@belgiantrain/shared';

export interface CalendarRule {
  serviceId: string;
  weekdays: boolean[]; // Monday first
  startDate: string;
  endDate: string;
}

export interface ShapePoint {
  lat: number;
  lon: number;
  dist: number | null;
}

export interface ParsedStopTime {
  seq: number;
  stopId: string;
  arrSec: number;
  depSec: number;
  shapeDist: number | null;
}

export interface ParsedTrip {
  id: string;
  routeId: string;
  serviceId: string;
  category: string;
  label: string;
  headsign: string;
  shapeId: string | null;
  stops: ParsedStopTime[];
}

export interface RouteInfo {
  id: string;
  shortName: string;
  longName: string;
  type: number;
}

export interface Schedule {
  version: string | null;
  datasetDate: string | null;
  stations: Map<string, Station>;
  routes: Map<string, RouteInfo>;
  trips: ParsedTrip[];
  tripsById: Map<string, ParsedTrip>;
  calendars: Map<string, CalendarRule>;
  exceptions: Map<string, Map<string, 1 | 2>>;
  shapes: Map<string, ShapePoint[]>;
}
