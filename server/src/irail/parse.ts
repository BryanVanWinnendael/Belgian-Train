import { brusselsDate, type Station } from '@belgiantrain/shared';

/** Every iRail JSON value is a string; lists can be a single object when they hold one item. */
type Json = Record<string, unknown>;

const record = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});
const list = (value: unknown): Json[] => {
  if (Array.isArray(value)) return value as Json[];
  if (value && typeof value === 'object') return [value as Json];
  return [];
};
const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const num = (value: unknown, fallback = 0): number => {
  const parsed = Number(value);
  return value !== '' && value !== undefined && Number.isFinite(parsed) ? parsed : fallback;
};
const flag = (value: unknown): boolean => value === '1' || value === 1 || value === true;

/** Buses and other replacement services appear on liveboards but are not trains. */
export function isTrainType(type: string, vehicle = ''): boolean {
  return !/BUS/i.test(type) && !/BUS/i.test(vehicle);
}

/** `BE.NMBS.IC2811` → `IC2811`. */
export function vehicleKey(id: string): string {
  return id.trim().replace(/^BE\.NMBS\./i, '').toUpperCase();
}

/** `2026-06-16` → `160626`, the date format of the vehicle and composition endpoints. */
export function irailDate(serviceDate: string): string {
  const [year, month, day] = serviceDate.split('-');
  if (!year || !month || !day) return serviceDate.replace(/-/g, '');
  return `${day}${month}${year.slice(2)}`;
}

function stationFrom(info: Json, fallbackName = ''): Station | null {
  const id = text(info.id);
  const lon = num(info.locationX, NaN);
  const lat = num(info.locationY, NaN);
  if (!id || !Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  return { id, name: text(info.standardname) || text(info.name) || fallbackName || id, lat, lon };
}

export function parseStations(payload: unknown): Station[] {
  return list(record(payload).station)
    .map((row) => stationFrom(row))
    .filter((station): station is Station => station !== null);
}

export interface LiveboardDeparture {
  vehicle: string;
  type: string;
  /** Scheduled departure, epoch seconds. */
  time: number;
  canceled: boolean;
}

export function parseLiveboard(payload: unknown): LiveboardDeparture[] {
  return list(record(record(payload).departures).departure)
    .map((row) => {
      const info = record(row.vehicleinfo);
      const vehicle = vehicleKey(text(row.vehicle) || text(info.name));
      return { vehicle, type: text(info.type), time: num(row.time), canceled: flag(row.canceled) };
    })
    .filter((row) => row.vehicle && row.time > 0 && isTrainType(row.type, row.vehicle));
}

export interface VehicleStop {
  station: Station;
  /** Scheduled times, epoch seconds. */
  schedArr: number;
  schedDep: number;
  arrDelay: number;
  depDelay: number;
  arrCanceled: boolean;
  depCanceled: boolean;
}

export interface ParsedVehicle {
  vehicle: string;
  category: string;
  label: string;
  serviceDate: string;
  stops: VehicleStop[];
}

/**
 * Parses `/v1/vehicle`. The service date comes from the stop's `departureConnection`
 * URI (`…/connections/8891405/20261205/IC2811`); without it, the Brussels date of the
 * first scheduled departure is used.
 */
export function parseVehicle(payload: unknown): ParsedVehicle | null {
  const root = record(payload);
  const info = record(root.vehicleinfo);
  const vehicle = vehicleKey(text(root.vehicle) || text(info.name));
  const type = text(info.type) || /^[A-Z]+/.exec(vehicle)?.[0] || '';
  if (!vehicle || !isTrainType(type, vehicle)) return null;

  const stops: VehicleStop[] = [];
  let connectionDate = '';
  for (const row of list(record(root.stops).stop)) {
    const station = stationFrom(record(row.stationinfo), text(row.station));
    if (!station) continue;
    const time = num(row.time);
    const schedDep = num(row.scheduledDepartureTime, time);
    const schedArr = num(row.scheduledArrivalTime, schedDep);
    if (!schedArr && !schedDep) continue;
    const delay = num(row.delay);
    const canceled = flag(row.canceled);
    stops.push({
      station,
      schedArr: schedArr || schedDep,
      schedDep: Math.max(schedDep || schedArr, schedArr),
      arrDelay: num(row.arrivalDelay, delay),
      depDelay: num(row.departureDelay, delay),
      arrCanceled: row.arrivalCanceled === undefined ? canceled : flag(row.arrivalCanceled),
      depCanceled: row.departureCanceled === undefined ? canceled : flag(row.departureCanceled),
    });
    connectionDate ||= /\/(\d{4})(\d{2})(\d{2})\//.exec(text(row.departureConnection))?.slice(1).join('-') ?? '';
  }
  if (stops.length < 2) return null;

  const number = text(info.number) || vehicle.replace(/^[A-Z]+/, '');
  return {
    vehicle,
    category: type,
    label: text(info.shortname) || `${type} ${number}`.trim(),
    serviceDate: connectionDate || brusselsDate(stops[0]!.schedDep * 1000),
    stops,
  };
}
