import { Readable } from 'node:stream';
import { parse } from 'csv-parse';
import { unzipSync } from 'fflate';
import { DateTime } from 'luxon';
import { parseGtfsTime, TIME_ZONE } from '@belgiantrain/shared';
import type { CalendarRule, ParsedTrip, RouteInfo, Schedule, ShapePoint } from './types.js';
import type { Station } from '@belgiantrain/shared';

type Row = Record<string, string | undefined>;
const v = (row: Row, key: string): string => row[key] ?? '';

async function forEachRow(buffer: Uint8Array, onRow: (row: Row) => void): Promise<void> {
  const parser = parse({ bom: true, columns: true, skip_empty_lines: true, relax_column_count: true });
  Readable.from([Buffer.from(buffer)]).pipe(parser);
  for await (const raw of parser) onRow(raw as Row);
}

function number(value: string | undefined, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && value !== '' ? parsed : fallback;
}

function toDate(value: string): string {
  if (!value || value.length !== 8) return '';
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

export async function parseGtfsZip(buffer: Buffer): Promise<Schedule> {
  const files = unzipSync(new Uint8Array(buffer));
  const read = (name: string): Uint8Array | undefined => files[`${name}.txt`] ?? files[name];

  const rawStops = new Map<string, { lat: number; lon: number }>();
  const stopBuffer = read('stops');
  if (stopBuffer) {
    await forEachRow(stopBuffer, (row) => {
      const id = v(row, 'stop_id');
      if (id) rawStops.set(id, { lat: number(v(row, 'stop_lat')), lon: number(v(row, 'stop_lon')) });
    });
  }

  const stations = new Map<string, Station>();
  if (stopBuffer) {
    await forEachRow(stopBuffer, (row) => {
      const id = v(row, 'stop_id');
      const parent = v(row, 'parent_station') ? rawStops.get(v(row, 'parent_station')) : undefined;
      const coords = parent ?? rawStops.get(id);
      if (id && coords) stations.set(id, { id, name: v(row, 'stop_name') || id, ...coords });
    });
  }

  const routes = new Map<string, RouteInfo>();
  const routeBuffer = read('routes');
  if (routeBuffer) {
    await forEachRow(routeBuffer, (row) => {
      const id = v(row, 'route_id');
      if (id) {
        routes.set(id, {
          id,
          shortName: v(row, 'route_short_name'),
          longName: v(row, 'route_long_name'),
          type: number(v(row, 'route_type'), 2),
        });
      }
    });
  }

  const stopTimeBuffer = read('stop_times');
  const sequenced = new Map<string, Array<{ seq: number; stopId: string; arrSec: number; depSec: number; shapeDist: number | null }>>();
  if (stopTimeBuffer) {
    await forEachRow(stopTimeBuffer, (row) => {
      const tripId = v(row, 'trip_id');
      const list = sequenced.get(tripId) ?? [];
      list.push({
        seq: number(v(row, 'stop_sequence')),
        stopId: v(row, 'stop_id'),
        arrSec: parseGtfsTime(v(row, 'arrival_time')) ?? 0,
        depSec: parseGtfsTime(v(row, 'departure_time')) ?? parseGtfsTime(v(row, 'arrival_time')) ?? 0,
        shapeDist: v(row, 'shape_dist_traveled') ? number(v(row, 'shape_dist_traveled')) : null,
      });
      sequenced.set(tripId, list);
    });
  }

  const trips: ParsedTrip[] = [];
  const tripBuffer = read('trips');
  if (tripBuffer) {
    await forEachRow(tripBuffer, (row) => {
      const route = routes.get(v(row, 'route_id'));
      const category = route?.shortName || route?.longName || 'TRAIN';
      const numberText = v(row, 'trip_short_name') || v(row, 'trip_id').replace(/\D/g, '') || '';
      trips.push({
        id: v(row, 'trip_id'),
        routeId: v(row, 'route_id'),
        serviceId: v(row, 'service_id'),
        category,
        label: `${category}${numberText ? ` ${numberText}` : ''}`.trim(),
        headsign: v(row, 'trip_headsign') || route?.longName || '',
        shapeId: v(row, 'shape_id') || null,
        stops: (sequenced.get(v(row, 'trip_id')) ?? [])
          .sort((a, b) => a.seq - b.seq)
          .map(({ seq, stopId, arrSec, depSec, shapeDist }) => ({ seq, stopId, arrSec, depSec, shapeDist })),
      });
    });
  }

  const calendars = new Map<string, CalendarRule>();
  const calendarBuffer = read('calendar');
  if (calendarBuffer) {
    await forEachRow(calendarBuffer, (row) => {
      calendars.set(v(row, 'service_id'), {
        serviceId: v(row, 'service_id'),
        weekdays: [
          v(row, 'monday') === '1',
          v(row, 'tuesday') === '1',
          v(row, 'wednesday') === '1',
          v(row, 'thursday') === '1',
          v(row, 'friday') === '1',
          v(row, 'saturday') === '1',
          v(row, 'sunday') === '1',
        ],
        startDate: toDate(v(row, 'start_date')),
        endDate: toDate(v(row, 'end_date')),
      });
    });
  }

  const exceptions = new Map<string, Map<string, 1 | 2>>();
  const exceptionBuffer = read('calendar_dates');
  if (exceptionBuffer) {
    await forEachRow(exceptionBuffer, (row) => {
      const date = toDate(v(row, 'date'));
      const value: 1 | 2 = number(v(row, 'exception_type')) === 1 ? 1 : 2;
      const byService = exceptions.get(date) ?? new Map<string, 1 | 2>();
      byService.set(v(row, 'service_id'), value);
      exceptions.set(date, byService);
    });
  }

  const shapes = new Map<string, ShapePoint[]>();
  const shapeBuffer = read('shapes');
  if (shapeBuffer) {
    const sequencedShapes = new Map<string, Array<ShapePoint & { seq: number }>>();
    await forEachRow(shapeBuffer, (row) => {
      const id = v(row, 'shape_id');
      const list = sequencedShapes.get(id) ?? [];
      list.push({
        seq: number(v(row, 'shape_pt_sequence')),
        lat: number(v(row, 'shape_pt_lat')),
        lon: number(v(row, 'shape_pt_lon')),
        dist: v(row, 'shape_dist_traveled') ? number(v(row, 'shape_dist_traveled')) : null,
      });
      sequencedShapes.set(id, list);
    });
    for (const [id, list] of sequencedShapes) {
      shapes.set(
        id,
        list.sort((a, b) => a.seq - b.seq).map(({ lat, lon, dist }) => ({ lat, lon, dist })),
      );
    }
  }

  let version: string | null = null;
  let datasetDate: string | null = null;
  const infoBuffer = read('feed_info');
  if (infoBuffer) {
    await forEachRow(infoBuffer, (row) => {
      version = v(row, 'feed_version') || null;
      datasetDate = toDate(v(row, 'feed_start_date')) || null;
    });
  }

  return {
    version,
    datasetDate,
    stations,
    routes,
    trips,
    tripsById: new Map(trips.map((trip) => [trip.id, trip])),
    calendars,
    exceptions,
    shapes,
  };
}

export function serviceActiveOn(schedule: Schedule, serviceId: string, serviceDate: string): boolean {
  const exception = schedule.exceptions.get(serviceDate)?.get(serviceId);
  if (exception !== undefined) return exception === 1;
  const rule = schedule.calendars.get(serviceId);
  if (!rule) return false;
  if (serviceDate < rule.startDate || serviceDate > rule.endDate) return false;
  const weekday = DateTime.fromISO(serviceDate, { zone: TIME_ZONE }).weekday;
  return rule.weekdays[weekday - 1] ?? false;
}
