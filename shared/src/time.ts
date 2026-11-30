import { DateTime } from 'luxon';

export const TIME_ZONE = 'Europe/Brussels';

/** Parse HH:MM:SS (hours may exceed 24). Returns null for empty/malformed values. */
export function parseGtfsTime(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{1,3}):([0-5]\d):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  const [, h, m, s] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

/**
 * GTFS times are seconds since "noon minus 12 hours" of the service date in the
 * agency time zone. Anchoring at local noon and subtracting 12 real hours keeps
 * DST change days correct (2026-03-29 and 2026-10-25).
 */
export function gtfsSecondsToEpoch(serviceDate: string, seconds: number): number {
  const noon = DateTime.fromISO(`${serviceDate}T12:00:00`, { zone: TIME_ZONE });
  if (!noon.isValid) throw new Error(`Invalid service date: ${serviceDate}`);
  return noon.toSeconds() - 12 * 3600 + seconds;
}

export function gtfsTimeToEpoch(serviceDate: string, value: string): number {
  const seconds = parseGtfsTime(value);
  if (seconds === null) throw new Error(`Invalid GTFS time: ${JSON.stringify(value)}`);
  return gtfsSecondsToEpoch(serviceDate, seconds);
}

export function brusselsDate(epochMs: number): string {
  return DateTime.fromMillis(epochMs, { zone: TIME_ZONE }).toISODate() ?? '';
}

export function addDays(serviceDate: string, days: number): string {
  return DateTime.fromISO(serviceDate, { zone: TIME_ZONE }).plus({ days }).toISODate() ?? '';
}

/** Today's service date plus yesterday's, for trips running past 24:00:00. */
export function relevantServiceDates(nowMs: number): string[] {
  const today = brusselsDate(nowMs);
  return [addDays(today, -1), today];
}

export function epochToLocalTime(epochSec: number): string {
  return DateTime.fromSeconds(epochSec, { zone: TIME_ZONE }).toFormat('HH:mm');
}
