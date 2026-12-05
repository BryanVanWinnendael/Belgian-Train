import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { addDays, brusselsDate, parseServiceTime, relevantServiceDates, serviceTimeToEpoch, TIME_ZONE } from '../src/index.js';

describe('service time parsing', () => {
  it('parses normal and >24:00 times and rejects malformed input', () => {
    expect(parseServiceTime('08:05:30')).toBe(8 * 3600 + 5 * 60 + 30);
    expect(parseServiceTime('08:05')).toBe(8 * 3600 + 5 * 60);
    expect(parseServiceTime('24:20:00')).toBe(24 * 3600 + 20 * 60);
    expect(parseServiceTime('')).toBeNull();
    expect(parseServiceTime('08:60:00')).toBeNull();
  });
});

describe('service-day conversion', () => {
  it('uses midnight on a normal day', () => {
    expect(serviceTimeToEpoch('2026-06-15', '00:00:00')).toBe(
      DateTime.fromISO('2026-06-15T00:00:00', { zone: TIME_ZONE }).toSeconds(),
    );
  });

  it('keeps the spring-forward day (2026-03-29) anchored to noon minus 12 hours', () => {
    const epoch = serviceTimeToEpoch('2026-03-29', '02:30:00');
    // EU jumps 02:00 CET -> 03:00 CEST, so 02:30 on the service day is 01:30 CET.
    expect(DateTime.fromSeconds(epoch, { zone: TIME_ZONE }).toFormat('HH:mm')).toBe('01:30');
    expect(DateTime.fromSeconds(epoch, { zone: 'utc' }).toISO({ suppressMilliseconds: true })).toBe('2026-03-29T00:30:00Z');
  });

  it('keeps the fall-back day (2026-10-25) anchored to noon minus 12 hours', () => {
    const epoch = serviceTimeToEpoch('2026-10-25', '02:30:00');
    expect(DateTime.fromSeconds(epoch, { zone: TIME_ZONE }).toFormat('HH:mm')).toBe('02:30');
    expect(DateTime.fromSeconds(epoch, { zone: 'utc' }).toISO({ suppressMilliseconds: true })).toBe('2026-10-25T01:30:00Z');
  });
});

describe('service dates', () => {
  it('returns today and yesterday in the Brussels time zone', () => {
    const now = DateTime.fromISO('2026-06-14T23:30:00', { zone: 'utc' }).toMillis(); // 01:30 Brussels
    expect(brusselsDate(now)).toBe('2026-06-15');
    expect(relevantServiceDates(now)).toEqual(['2026-06-14', '2026-06-15']);
    expect(addDays('2026-03-28', 1)).toBe('2026-03-29');
  });
});
