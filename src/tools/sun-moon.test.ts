/**
 * Unit tests for the sun and moon tool and the shared moon module
 */

import { describe, it, expect } from 'vitest';
import {
  handleSunMoon,
  findPrincipalPhases,
  SunMoonInputSchema,
  type SunMoonDay,
  type MoonPhaseEvent,
} from './sun-moon.js';
import { fetchMoonDays, type MoonDay } from '../domain/moon.js';
import type { ProxyClient } from '../domain/proxy-client.js';

/** Stub MET moon responses: phase advances 12.2° per day from phaseStart */
function stubProxy(options: { phaseStart?: number; cached?: boolean; riseSet?: boolean } = {}) {
  const { phaseStart = 300, cached = false, riseSet = true } = options;
  const paths: string[] = [];
  const client = {
    fetch: async (path: string) => {
      paths.push(path);
      const date = new URLSearchParams(path.split('?')[1]).get('date') as string;
      const dayIndex = paths.length - 1;
      return {
        data: {
          properties: {
            moonrise: { time: riseSet ? `${date}T03:00+00:00` : null },
            moonset: { time: riseSet ? `${date}T11:00+00:00` : null },
            high_moon: { time: `${date}T07:00+00:00`, disc_centre_elevation: 10, visible: true },
            low_moon: { time: `${date}T19:00+00:00`, disc_centre_elevation: -40, visible: false },
            moonphase: (phaseStart + 12.2 * dayIndex) % 360,
          },
        },
        status: 200,
        headers: new Headers(),
        cache: { cached, ageSeconds: cached ? 60 + dayIndex : undefined },
      };
    },
  } as unknown as ProxyClient;
  return { client, paths };
}

async function run(args: Record<string, unknown>, proxy = stubProxy()) {
  const input = SunMoonInputSchema.parse(args);
  const result = await handleSunMoon(input, proxy.client);
  expect(result.isError).toBeFalsy();
  return result.structuredContent as {
    source: { product: string; cached: boolean; ageSeconds?: number };
    days: SunMoonDay[];
    moon_phases: MoonPhaseEvent[];
  };
}

const SKIEN = { lat: 59.21, lon: 9.61 };

describe('handleSunMoon', () => {
  it('returns sun times matching MET for Skien on 1 Jan 2027', async () => {
    const { days } = await run({ location: SKIEN, startDate: '2027-01-01', days: 1 });
    const [day] = days;
    expect(day.sun_status).toBe('normal');
    expect(day.sunrise).toMatch(/^2027-01-01T08:1[67]/); // MET: 08:16
    expect(day.sunset).toMatch(/^2027-01-01T14:3[34]/); // MET: 14:33
    expect(day.day_length_hours).toBeCloseTo(6.3, 1);
    expect(day.solar_noon_elevation).toBeCloseTo(7.8, 1);
    expect(day.astronomical_dusk).toMatch(/^2027-01-01T17:1/);
  });

  it('describes the dark night and its moon-free part', async () => {
    const { days } = await run({ location: SKIEN, startDate: '2027-01-01', days: 1 });
    const night = days[0].dark_night;
    expect(night).not.toBeNull();
    expect(night?.from).toMatch(/^2027-01-01T17:1/);
    expect(night?.to).toMatch(/^2027-01-02T05:3/);
    // Moon (stub) is up 03:00-11:00 UTC, so about 2.6 h of the night is moonlit
    expect(night?.moon_free_hours).toBeCloseTo((night?.hours ?? 0) - 2.6, 0);
  });

  it('reports midnight sun and polar night', async () => {
    const summer = await run({ location: { lat: 69.65, lon: 18.96 }, startDate: '2027-06-20', days: 1 });
    expect(summer.days[0]).toMatchObject({ sun_status: 'midnight_sun', day_length_hours: 24, dark_night: null });

    const winter = await run({ location: { lat: 78.22, lon: 15.65 }, startDate: '2027-01-10', days: 1 });
    expect(winter.days[0]).toMatchObject({ sun_status: 'polar_night', day_length_hours: 0, sunrise: null });
    expect(winter.days[0].dark_night?.hours).toBeGreaterThan(12);
  });

  it('has no astronomical darkness in Skien in June', async () => {
    const { days } = await run({ location: SKIEN, startDate: '2027-06-10', days: 1 });
    expect(days[0].dark_night).toBeNull();
    expect(days[0].astronomical_dusk).toBeNull();
  });

  it('fetches moon data for each day plus one, in UTC', async () => {
    const proxy = stubProxy();
    const { days } = await run({ location: SKIEN, startDate: '2027-01-01', days: 3 }, proxy);
    expect(days.map((d) => d.date)).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
    expect(proxy.paths).toHaveLength(4);
    expect(proxy.paths[0]).toContain('/weatherapi/sunrise/3.0/moon?');
    expect(proxy.paths[0]).toContain('date=2027-01-01');
    expect(proxy.paths[0]).toContain('offset=%2B00%3A00');
    expect(days[0]).toMatchObject({
      moonrise: '2027-01-01T03:00:00.000Z',
      moonset: '2027-01-01T11:00:00.000Z',
      moon_phase: 'waning_crescent', // stub phase 300°
    });
  });

  it('lists principal phases in the range', async () => {
    const { moon_phases } = await run(
      { location: SKIEN, startDate: '2027-01-01', days: 5 },
      stubProxy({ phaseStart: 330 })
    );
    expect(moon_phases.map((p) => p.phase)).toEqual(['new_moon']);
  });

  it('exposes proxy cache metadata', async () => {
    const { source } = await run(
      { location: SKIEN, startDate: '2027-01-01', days: 2 },
      stubProxy({ cached: true })
    );
    expect(source).toMatchObject({ product: 'Sunrise 3.0', cached: true, ageSeconds: 62 });
  });

  it('rejects an invalid date', async () => {
    const input = SunMoonInputSchema.parse({ location: SKIEN, startDate: '2027-13-45' });
    const result = await handleSunMoon(input, stubProxy().client);
    expect(result.isError).toBe(true);
  });
});

describe('findPrincipalPhases', () => {
  const day = (date: string, phase: number): MoonDay => ({
    date,
    rise: null,
    set: null,
    upAllDay: false,
    phase,
  });

  it('interpolates the time of each phase between days', () => {
    const events = findPrincipalPhases([
      day('2027-01-07', 354),
      day('2027-01-08', 6), // wraps past 360
      day('2027-01-15', 84),
      day('2027-01-16', 96),
    ]);
    expect(events).toEqual([
      { phase: 'new_moon', approximate_time: '2027-01-07T12:00:00.000Z' },
      { phase: 'first_quarter', approximate_time: '2027-01-15T12:00:00.000Z' },
    ]);
  });
});

describe('fetchMoonDays', () => {
  it('reports cached only when every response was cached', async () => {
    const result = await fetchMoonDays(['2027-01-01', '2027-01-02'], 59.21, 9.61, stubProxy().client);
    expect(result.cache.cached).toBe(false);
    expect(result.days).toHaveLength(2);
  });
});
