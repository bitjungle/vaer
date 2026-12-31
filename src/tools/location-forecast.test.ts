/**
 * Unit tests for the location forecast tool's field mapping
 * Uses a stub proxy client with a MET-shaped "complete" response.
 */

import { describe, it, expect } from 'vitest';
import {
  handleLocationForecast,
  LocationForecastInputSchema,
  type WeatherPoint,
} from './location-forecast.js';
import type { ProxyClient } from '../domain/proxy-client.js';
import { globalModelNote } from '../domain/coverage-validator.js';

// One hourly entry (all fields) and one later 6-hourly entry, which in
// MET's data has no fog or gusts
const metResponse = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [9.61, 59.21, 23] },
  properties: {
    meta: { updated_at: '2027-01-01T08:00:00Z', units: {} },
    timeseries: [
      {
        time: '2027-01-01T22:00:00Z',
        data: {
          instant: {
            details: {
              air_temperature: -3.2,
              air_temperature_percentile_10: -4.1,
              air_temperature_percentile_90: -2.0,
              wind_speed: 2.1,
              wind_speed_of_gust: 4.5,
              wind_from_direction: 270,
              relative_humidity: 88.5,
              dew_point_temperature: -4.9,
              cloud_area_fraction: 12.5,
              cloud_area_fraction_low: 0,
              cloud_area_fraction_medium: 1.2,
              cloud_area_fraction_high: 11.8,
              fog_area_fraction: 0,
              apparent_air_temperature: -6.8,
              air_pressure_at_sea_level: 1021.4,
              ultraviolet_index_clear_sky: 0,
            },
          },
          next_1_hours: {
            summary: { symbol_code: 'clearsky_night' },
            details: {
              precipitation_amount: 0,
              precipitation_amount_min: 0,
              precipitation_amount_max: 0.3,
              probability_of_precipitation: 12.5,
              probability_of_thunder: 0.4,
            },
          },
        },
      },
      {
        time: '2027-01-05T00:00:00Z',
        data: {
          instant: {
            details: {
              air_temperature: -6,
              wind_speed: 1,
              cloud_area_fraction: 80,
              cloud_area_fraction_low: 75,
              cloud_area_fraction_medium: 10,
              cloud_area_fraction_high: 5,
            },
          },
          next_6_hours: { summary: { symbol_code: 'cloudy' } },
        },
      },
    ],
  },
};

const requestedPaths: string[] = [];
const stubProxyClient = {
  fetch: async (path: string) => {
    requestedPaths.push(path);
    return {
      data: metResponse,
      status: 200,
      headers: new Headers(),
      cache: { cached: false },
    };
  },
} as unknown as ProxyClient;

async function run(extra: Record<string, unknown> = {}): Promise<WeatherPoint[]> {
  const input = LocationForecastInputSchema.parse({
    location: { lat: 59.21, lon: 9.61 },
    timeWindow: { from: '2027-01-01T00:00:00Z', to: '2027-01-06T00:00:00Z' },
    ...extra,
  });
  const result = await handleLocationForecast(input, stubProxyClient);
  expect(result.isError).toBeFalsy();
  return (result.structuredContent as { hours: WeatherPoint[] }).hours;
}

describe('handleLocationForecast field mapping', () => {
  it('requests the "complete" Locationforecast product', async () => {
    await run();
    expect(requestedPaths.at(-1)).toMatch(
      /^\/weatherapi\/locationforecast\/2\.0\/complete\?/
    );
  });

  it('returns cloud layers, fog, dew point and gusts with units', async () => {
    const [hour] = await run();
    expect(hour).toMatchObject({
      cloud_area_fraction: 12.5,
      cloud_area_fraction_low: 0,
      cloud_area_fraction_low_unit: '%',
      cloud_area_fraction_medium: 1.2,
      cloud_area_fraction_medium_unit: '%',
      cloud_area_fraction_high: 11.8,
      cloud_area_fraction_high_unit: '%',
      fog_area_fraction: 0,
      fog_area_fraction_unit: '%',
      dew_point_temperature: -4.9,
      dew_point_temperature_unit: 'C',
      wind_speed_of_gust: 4.5,
      wind_speed_of_gust_unit: 'm/s',
    });
  });

  it('returns probabilities, "feels like", pressure, UV and precipitation range', async () => {
    const [hour] = await run();
    expect(hour).toMatchObject({
      probability_of_precipitation: 12.5,
      probability_of_precipitation_unit: '%',
      probability_of_thunder: 0.4,
      probability_of_thunder_unit: '%',
      precipitation_rate_min: 0,
      precipitation_rate_max: 0.3,
      apparent_air_temperature: -6.8,
      apparent_air_temperature_unit: 'C',
      air_pressure_at_sea_level: 1021.4,
      air_pressure_at_sea_level_unit: 'hPa',
      ultraviolet_index_clear_sky: 0,
    });
  });

  it('leaves out hourly-only probabilities in the 6-hourly part', async () => {
    const [, later] = await run();
    expect(later.probability_of_precipitation).toBeUndefined();
    expect(later.probability_of_thunder).toBeUndefined();
    expect(later.probability_of_thunder_unit).toBeUndefined();
  });

  it('leaves out fog and gusts (and their units) where MET has none', async () => {
    const [, later] = await run();
    expect(later.cloud_area_fraction_low).toBe(75);
    expect(later.fog_area_fraction).toBeUndefined();
    expect(later.fog_area_fraction_unit).toBeUndefined();
    expect(later.wind_speed_of_gust).toBeUndefined();
    expect(later.wind_speed_of_gust_unit).toBeUndefined();
  });

  it('returns temperature percentiles when includeProbabilistic is set', async () => {
    const [hour] = await run({ includeProbabilistic: true });
    expect(hour.air_temperature_p10).toBe(-4.1);
    expect(hour.air_temperature_p90).toBe(-2.0);
  });

  it('adds no model note inside the Nordic region', async () => {
    const input = LocationForecastInputSchema.parse({
      location: { lat: 59.21, lon: 9.61 },
      timeWindow: { from: '2027-01-01T00:00:00Z', to: '2027-01-06T00:00:00Z' },
    });
    const result = await handleLocationForecast(input, stubProxyClient);
    expect((result.structuredContent as { notes?: string[] }).notes).toBeUndefined();
  });

  it('notes the coarser global model outside the Nordic region', async () => {
    const input = LocationForecastInputSchema.parse({
      location: { lat: 48.85, lon: 2.35 },
      timeWindow: { from: '2027-01-01T00:00:00Z', to: '2027-01-06T00:00:00Z' },
    });
    const result = await handleLocationForecast(input, stubProxyClient);
    const notes = (result.structuredContent as { notes?: string[] }).notes;
    expect(notes).toEqual([globalModelNote(48.85, 2.35)]);
    expect((result.content[0] as { text: string }).text).toContain('Outside the Nordic region');
  });

  it('omits percentiles by default', async () => {
    const [hour] = await run();
    expect(hour.air_temperature_p10).toBeUndefined();
  });
});
