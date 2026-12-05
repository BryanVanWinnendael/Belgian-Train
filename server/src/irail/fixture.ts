import { readFileSync } from 'node:fs';
import { brusselsDate, relevantServiceDates, serviceTimeToEpoch, type Station } from '@belgiantrain/shared';
import type { FetchLike } from './client.js';

/**
 * Offline stand-in for api.irail.be, used by tests, e2e, perf runs and demos
 * (IRAIL_FIXTURE=fixtures/irail.json). Trips repeat every day; times are HH:MM on the
 * service date (hours may exceed 24). Responses use the real iRail JSON shape, so the
 * same client, parser and feed code run as in production.
 */
export interface FixtureStop {
  station: string;
  /** Arrival and departure at once; or use arr/dep. */
  time?: string;
  arr?: string;
  dep?: string;
  /** Delay in seconds at this stop (arrival and departure). */
  delay?: number;
  canceled?: boolean;
}

export interface FixtureTrip {
  vehicle: string;
  canceled?: boolean;
  stops: FixtureStop[];
}

export interface IrailFixture {
  stations: Station[];
  trips: FixtureTrip[];
}

export function loadFixture(path: string): IrailFixture {
  return JSON.parse(readFileSync(path, 'utf8')) as IrailFixture;
}

/** Liveboards list departures this far around "now", so a warm-up discovers every running trip. */
const LIVEBOARD_WINDOW_SEC = 3 * 3600;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private' },
  });

const s = (value: number | boolean): string => (typeof value === 'boolean' ? (value ? '1' : '0') : String(value));

function stationInfo(station: Station) {
  return {
    '@id': `http://irail.be/stations/NMBS/${station.id.replace(/^BE\.NMBS\./, '')}`,
    id: station.id,
    name: station.name,
    standardname: station.name,
    locationX: String(station.lon),
    locationY: String(station.lat),
  };
}

function typeOf(vehicle: string): string {
  return /^[A-Z]+/.exec(vehicle)?.[0] ?? '';
}

function stopTimes(stop: FixtureStop, serviceDate: string): { arr: number; dep: number } {
  const arr = serviceTimeToEpoch(serviceDate, stop.arr ?? stop.time ?? stop.dep ?? '00:00');
  const dep = serviceTimeToEpoch(serviceDate, stop.dep ?? stop.time ?? stop.arr ?? '00:00');
  return { arr, dep };
}

export function fixtureFetch(fixture: IrailFixture, clock: () => number): FetchLike {
  const stations = new Map(fixture.stations.map((station) => [station.id, station]));

  const vehicle = (id: string, date: string | null) => {
    const key = id.replace(/^BE\.NMBS\./, '');
    const trip = fixture.trips.find((candidate) => candidate.vehicle === key);
    if (!trip) return json({ error: 404, message: 'JourneyNotFoundException' }, 404);
    const serviceDate = date
      ? `20${date.slice(4, 6)}-${date.slice(2, 4)}-${date.slice(0, 2)}`
      : brusselsDate(clock());
    const compact = serviceDate.replace(/-/g, '');
    const number = key.replace(/^[A-Z]+/, '');
    const stops = trip.stops.map((stop, index) => {
      const station = stations.get(stop.station)!;
      const { arr, dep } = stopTimes(stop, serviceDate);
      const delay = stop.delay ?? 0;
      const canceled = Boolean(trip.canceled || stop.canceled);
      return {
        id: String(index),
        station: station.name,
        stationinfo: stationInfo(station),
        time: String(index === 0 ? dep : arr),
        scheduledArrivalTime: String(arr),
        scheduledDepartureTime: String(dep),
        delay: String(delay),
        arrivalDelay: String(delay),
        departureDelay: String(delay),
        canceled: s(canceled),
        arrivalCanceled: s(canceled),
        departureCanceled: s(canceled),
        left: '0',
        arrived: '0',
        isExtraStop: '0',
        departureConnection: `http://irail.be/connections/${station.id.replace(/^BE\.NMBS\.00/, '')}/${compact}/${key}`,
      };
    });
    return json({
      version: '1.4',
      timestamp: String(Math.floor(clock() / 1000)),
      vehicle: `BE.NMBS.${key}`,
      vehicleinfo: {
        name: `BE.NMBS.${key}`,
        shortname: `${typeOf(key)} ${number}`,
        number,
        type: typeOf(key),
        locationX: '0',
        locationY: '0',
        '@id': `http://irail.be/vehicle/${key}`,
      },
      stops: { number: String(stops.length), stop: stops },
    });
  };

  const liveboard = (stationId: string) => {
    const station = stations.get(stationId);
    if (!station) return json({ error: 400, message: 'Unknown station' }, 400);
    const nowSec = clock() / 1000;
    const departures: Array<Record<string, unknown>> = [];
    for (const serviceDate of relevantServiceDates(clock())) {
      for (const trip of fixture.trips) {
        trip.stops.forEach((stop, index) => {
          if (stop.station !== stationId || index === trip.stops.length - 1) return;
          const { dep } = stopTimes(stop, serviceDate);
          if (Math.abs(dep - nowSec) > LIVEBOARD_WINDOW_SEC) return;
          const last = stations.get(trip.stops[trip.stops.length - 1]!.station)!;
          departures.push({
            id: String(departures.length),
            station: last.name,
            stationinfo: stationInfo(last),
            time: String(dep),
            delay: String(stop.delay ?? 0),
            canceled: s(Boolean(trip.canceled || stop.canceled)),
            left: '0',
            isExtra: '0',
            vehicle: `BE.NMBS.${trip.vehicle}`,
            vehicleinfo: {
              name: `BE.NMBS.${trip.vehicle}`,
              shortname: `${typeOf(trip.vehicle)} ${trip.vehicle.replace(/^[A-Z]+/, '')}`,
              number: trip.vehicle.replace(/^[A-Z]+/, ''),
              type: typeOf(trip.vehicle),
            },
          });
        });
      }
    }
    return json({
      version: '1.4',
      station: station.name,
      stationinfo: stationInfo(station),
      departures: { number: String(departures.length), departure: departures },
    });
  };

  return async (url: string) => {
    const parsed = new URL(url);
    const params = parsed.searchParams;
    switch (parsed.pathname) {
      case '/v1/stations':
        return json({ version: '1.4', station: fixture.stations.map(stationInfo) });
      case '/v1/liveboard':
        return liveboard(params.get('id') ?? '');
      case '/v1/vehicle':
        return vehicle(params.get('id') ?? '', params.get('date'));
      default:
        return json({ error: 404, message: 'Not in fixture' }, 404);
    }
  };
}
