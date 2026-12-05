import { DateTime } from 'luxon';

export const TIME_ZONE = 'Europe/Brussels';

/** Parse HH:MM or HH:MM:SS (hours may exceed 24). Returns null for empty/malformed values. */
export function parseServiceTime(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(value.trim());
  if (!match) return null;
  const [, h, m, s] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s ?? 0);
}

/**
 * Trip times are stored as seconds since "noon minus 12 hours" of the trip's service date
 * (the Brussels date of its first departure). Anchoring at local noon and subtracting 12 real
 * hours keeps DST change days correct (2026-03-29 and 2026-10-25).
 */
export function serviceSecondsToEpoch(serviceDate: string, seconds: number): number {
  return serviceDateBase(serviceDate) + seconds;
}

// The engine calls this for every stop of every train each tick; a Luxon zone lookup
// per call was ~3 s per tick on a full day. The base only depends on the date.
const baseCache = new Map<string, number>();
export function serviceDateBase(serviceDate: string): number {
  const cached = baseCache.get(serviceDate);
  if (cached !== undefined) return cached;
  const noon = DateTime.fromISO(`${serviceDate}T12:00:00`, { zone: TIME_ZONE });
  if (!noon.isValid) throw new Error(`Invalid service date: ${serviceDate}`);
  const base = noon.toSeconds() - 12 * 3600;
  if (baseCache.size > 64) baseCache.clear();
  baseCache.set(serviceDate, base);
  return base;
}

export function serviceTimeToEpoch(serviceDate: string, value: string): number {
  const seconds = parseServiceTime(value);
  if (seconds === null) throw new Error(`Invalid service time: ${JSON.stringify(value)}`);
  return serviceSecondsToEpoch(serviceDate, seconds);
}

export function brusselsDate(epochMs: number): string {
  return DateTime.fromMillis(epochMs, { zone: TIME_ZONE }).toISODate() ?? '';
}

export function addDays(serviceDate: string, days: number): string {
  return DateTime.fromISO(serviceDate, { zone: TIME_ZONE }).plus({ days }).toISODate() ?? '';
}

/** Today's service date plus yesterday's, for trips running past midnight. */
export function relevantServiceDates(nowMs: number): string[] {
  const today = brusselsDate(nowMs);
  return [addDays(today, -1), today];
}

export function epochToLocalTime(epochSec: number): string {
  return DateTime.fromSeconds(epochSec, { zone: TIME_ZONE }).toFormat('HH:mm');
}
