/**
 * Unit tests for the stargazing assessment tool
 */

import { describe, it, expect } from 'vitest';
import {
  rateHour,
  handleAssessStargazing,
  AssessStargazingInputSchema,
} from './assess-stargazing.js';
import { isMoonUp, type MoonDay } from '../domain/moon.js';
import type { WeatherPoint } from './location-forecast.js';
import type { ProxyClient } from '../domain/proxy-client.js';

function hour(overrides: Partial<WeatherPoint> = {}): WeatherPoint {
  return {
    time: '2027-01-05T22:00:00Z',
    air_temperature: -5,
    air_temperature_unit: 'C',
    wind_speed: 2,
    wind_speed_unit: 'm/s',
    wind_speed_of_gust: 4,
    precipitation_rate: 0,
    cloud_area_fraction: 0,
    cloud_area_fraction_high: 0,
    fog_area_fraction: 0,
    dew_point_temperature: -12,
    symbol_code: 'clearsky_night',
    ...overrides,
  };
}

describe('rateHour', () => {
  it('rates a clear, dark, calm, moonless hour as excellent', () => {
    const result = rateHour(hour(), 'astronomical_night', false, 3, 'deep_sky');
    expect(result.rating).toBe('excellent');
    expect(result.dewRisk).toBe(false);
  });

  it.each([
    [5, 'excellent'],
    [20, 'good'],
    [45, 'fair'],
    [80, 'poor'],
  ] as const)('rates %d%% cloud as %s', (cloud, rating) => {
    const result = rateHour(
      hour({ cloud_area_fraction: cloud }),
      'astronomical_night',
      false,
      0,
      'deep_sky'
    );
    expect(result.rating).toBe(rating);
  });

  it('rates fog and precipitation as poor', () => {
    expect(rateHour(hour({ fog_area_fraction: 50 }), 'astronomical_night', false, 0, 'deep_sky').rating).toBe('poor');
    expect(rateHour(hour({ precipitation_rate: 0.5 }), 'astronomical_night', false, 0, 'deep_sky').rating).toBe('poor');
  });

  it('penalises high cloud for deep sky only', () => {
    const thinCirrus = hour({ cloud_area_fraction: 8, cloud_area_fraction_high: 60 });
    expect(rateHour(thinCirrus, 'astronomical_night', false, 0, 'deep_sky').rating).toBe('fair');
    expect(rateHour(thinCirrus, 'astronomical_night', false, 0, 'planets_moon').rating).toBe('excellent');
  });

  it('penalises a bright moon for deep sky but not for planets', () => {
    expect(rateHour(hour(), 'astronomical_night', true, 90, 'deep_sky').rating).toBe('fair');
    expect(rateHour(hour(), 'astronomical_night', true, 30, 'deep_sky').rating).toBe('good');
    expect(rateHour(hour(), 'astronomical_night', false, 90, 'deep_sky').rating).toBe('excellent');
    expect(rateHour(hour(), 'astronomical_night', true, 90, 'planets_moon').rating).toBe('excellent');
  });

  it('rates twilight by target', () => {
    expect(rateHour(hour(), 'astronomical_twilight', false, 0, 'deep_sky').rating).toBe('fair');
    expect(rateHour(hour(), 'nautical_twilight', false, 0, 'planets_moon').rating).toBe('good');
  });

  it('penalises gusts', () => {
    expect(rateHour(hour({ wind_speed_of_gust: 10 }), 'astronomical_night', false, 0, 'deep_sky').rating).toBe('good');
    expect(rateHour(hour({ wind_speed_of_gust: 15 }), 'astronomical_night', false, 0, 'deep_sky').rating).toBe('fair');
  });

  it('flags dew or frost risk without changing the rating', () => {
    const frost = rateHour(hour({ air_temperature: -5, dew_point_temperature: -6 }), 'astronomical_night', false, 0, 'deep_sky');
    expect(frost.rating).toBe('excellent');
    expect(frost.dewRisk).toBe(true);
    expect(frost.reasons.join(' ')).toContain('Frost');

    const dew = rateHour(hour({ air_temperature: 8, dew_point_temperature: 7 }), 'astronomical_night', false, 0, 'deep_sky');
    expect(dew.reasons.join(' ')).toContain('Dew');
  });
});

describe('isMoonUp', () => {
  const days: MoonDay[] = [
    { date: '2027-01-01', rise: new Date('2027-01-01T01:48:00Z'), set: new Date('2027-01-01T10:27:00Z'), upAllDay: false, phase: 284 },
    { date: '2027-01-02', rise: new Date('2027-01-02T03:18:00Z'), set: new Date('2027-01-02T10:32:00Z'), upAllDay: false, phase: 295 },
  ];

  it('is up between moonrise and moonset', () => {
    expect(isMoonUp(new Date('2027-01-01T05:00:00Z'), days)).toBe(true);
  });

  it('is down between moonset and the next moonrise', () => {
    expect(isMoonUp(new Date('2027-01-01T20:00:00Z'), days)).toBe(false);
  });

  it('is down before the first event when that event is a rise', () => {
    expect(isMoonUp(new Date('2027-01-01T00:30:00Z'), days)).toBe(false);
  });

  it('uses visibility on days without rise or set (polar regions)', () => {
    const polar = (upAllDay: boolean): MoonDay[] => [
      { date: '2027-01-01', rise: null, set: null, upAllDay, phase: 284 },
    ];
    expect(isMoonUp(new Date('2027-01-01T12:00:00Z'), polar(false))).toBe(false);
    expect(isMoonUp(new Date('2027-01-01T12:00:00Z'), polar(true))).toBe(true);
  });
});

describe('handleAssessStargazing', () => {
  // Clear night in Skien from 18:00 to 23:00 UTC on 5 Jan; cloud from 21:00
  const forecastHours = [18, 19, 20, 21, 22, 23].map((h) => ({
    time: `2027-01-05T${h}:00:00Z`,
    data: {
      instant: {
        details: {
          air_temperature: -6,
          wind_speed: 1.5,
          wind_speed_of_gust: 3,
          dew_point_temperature: -12,
          cloud_area_fraction: h < 21 ? 2 : 90,
          cloud_area_fraction_low: h < 21 ? 0 : 85,
          cloud_area_fraction_medium: 0,
          cloud_area_fraction_high: h < 21 ? 2 : 20,
          fog_area_fraction: 0,
        },
      },
      next_1_hours: {
        summary: { symbol_code: 'clearsky_night' },
        details: { precipitation_amount: 0 },
      },
    },
  }));

  const forecastResponse = {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [9.61, 59.21, 23] },
    properties: { meta: { updated_at: '2027-01-05T12:00:00Z', units: {} }, timeseries: forecastHours },
  };

  function moonResponse(date: string) {
    return {
      properties: {
        moonrise: { time: `${date}T08:00+00:00` },
        moonset: { time: `${date}T12:00+00:00` },
        high_moon: { time: `${date}T10:00+00:00`, disc_centre_elevation: 5, visible: true },
        low_moon: { time: `${date}T22:00+00:00`, disc_centre_elevation: -50, visible: false },
        moonphase: 335,
      },
    };
  }

  const alertsResponse = {
    features: [
      {
        when: { interval: ['2027-01-05T12:00:00+00:00', '2027-01-06T06:00:00+00:00'] },
        properties: {
          id: 'x',
          event: 'icing',
          eventAwarenessName: 'Icing',
          title: 'Icing',
          area: 'Telemark',
          awareness_level: '2; yellow; Moderate',
          severity: 'Moderate',
          certainty: 'Likely',
          geographicDomain: 'land',
          description: 'Ice on roads',
        },
      },
    ],
  };

  const paths: string[] = [];
  const stubProxyClient = {
    fetch: async (path: string) => {
      paths.push(path);
      const data = path.includes('/sunrise/3.0/moon')
        ? moonResponse(new URLSearchParams(path.split('?')[1]).get('date') as string)
        : path.includes('/metalerts/2.0/')
          ? alertsResponse
          : forecastResponse;
      return { data, status: 200, headers: new Headers(), cache: { cached: false } };
    },
  } as unknown as ProxyClient;

  async function run() {
    const input = AssessStargazingInputSchema.parse({
      location: { lat: 59.21, lon: 9.61 },
      timeWindow: { from: '2027-01-05T18:00:00Z', to: '2027-01-05T23:00:00Z' },
    });
    const result = await handleAssessStargazing(input, stubProxyClient);
    expect(result.isError).toBeFalsy();
    return result.structuredContent as {
      source: { provider: string; product: string; licenseUri: string };
      target: string;
      nights: Array<Record<string, unknown>>;
      slots: Array<{ time: string; rating: string; moon_up: boolean }>;
      bestWindows: Array<{ from: string; to: string; duration_hours: number; rating: string }>;
      alerts?: Array<{ event_name: string; awareness_level: string }>;
    };
  }

  it('rates the dark hours and finds the clear window', async () => {
    const output = await run();
    expect(output.target).toBe('deep_sky');
    // 18:00 is astronomical night in Skien in January (dusk is about 17:16)
    expect(output.slots.map((s) => s.rating)).toEqual([
      'excellent', 'excellent', 'excellent', 'poor', 'poor', 'poor',
    ]);
    expect(output.bestWindows[0]).toEqual({
      from: '2027-01-05T18:00:00Z',
      to: '2027-01-05T20:00:00Z',
      duration_hours: 3,
      rating: 'excellent',
    });
  });

  it('reports sun and moon facts for the night', async () => {
    const output = await run();
    expect(output.nights).toHaveLength(1);
    const night = output.nights[0];
    expect(night.night_of).toBe('2027-01-05');
    expect(night.astronomical_darkness).toBe(true);
    expect(night.sunset).toMatch(/^2027-01-05T14:3\d/);
    expect(night.sunrise).toMatch(/^2027-01-06T08:1\d/);
    expect(night.astronomical_dusk).toMatch(/^2027-01-05T17:1\d/);
    expect(night.moonrise).toBe('2027-01-06T08:00:00.000Z');
    expect(night.moon_phase).toBe('waning_crescent');
    expect(night.moon_illumination).toBe(5);
    expect(night.clear_dark_hours).toBe(3);
  });

  it('includes MET warnings that overlap the window', async () => {
    const output = await run();
    expect(output.alerts).toEqual([
      expect.objectContaining({ event_name: 'Icing', awareness_level: 'yellow' }),
    ]);
  });

  it('uses MET Sunrise 3.0 for the moon and credits both products', async () => {
    const output = await run();
    expect(paths.some((p) => p.startsWith('/weatherapi/sunrise/3.0/moon?'))).toBe(true);
    expect(paths.some((p) => p.includes('offset=%2B00%3A00'))).toBe(true);
    expect(output.source.provider).toBe('MET Norway');
    expect(output.source.product).toBe('Locationforecast 2.0, Sunrise 3.0');
    expect(output.source.licenseUri).toBe('https://api.met.no/doc/License');
  });
});
