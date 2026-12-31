/**
 * Shared parts of the sky tools: attribution for the astronomy data, and the
 * MET cloud forecast for an observing window (which ties the sky to the
 * weather).
 */

import { z } from 'zod';
import { ProxyClient } from '../domain/proxy-client.js';
import { SourceMetadataSchema } from '../domain/schemas/common.js';
import type { DarkWindow } from '../domain/astronomy.js';
import {
  handleLocationForecast,
  type LocationForecastOutput,
} from './location-forecast.js';

/** Attribution for computed positions, catalogs and charts */
export const SKY_SOURCE = {
  provider: 'VÆR sky service',
  product: 'Skyfield (JPL DE440s ephemeris), Starplot (OpenNGC and Big Sky catalogs)',
  licenseUri: 'https://starplot.dev',
  creditLine:
    'Positions computed with Skyfield from the JPL DE440s ephemeris; deep-sky and star catalogs (OpenNGC, Big Sky) and charts from Starplot',
  cached: false,
} as const;

export const DarkWindowSchema = z.object({
  from: z.string(),
  to: z.string(),
  darkness: z
    .enum(['astronomical', 'nautical', 'civil', 'none'])
    .describe('Darkest level: astronomical (sun below -18°) to none (white night / midnight sun)'),
});

export function serializeDarkWindow(window: DarkWindow): z.infer<typeof DarkWindowSchema> {
  return {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    darkness: window.darkness,
  };
}

export function darknessNote(window: DarkWindow): string | undefined {
  switch (window.darkness) {
    case 'astronomical':
      return undefined;
    case 'nautical':
      return 'No astronomical darkness tonight (bright Nordic night): faint deep-sky objects will be hard to see.';
    case 'civil':
      return 'Only civil twilight tonight (white night): stick to the Moon, planets and the brightest stars.';
    case 'none':
      return 'The sun does not set far enough for any darkness (midnight sun): only the Moon and the brightest planets may be visible.';
  }
}

/** Clear hour: total cloud cover at or below this percentage */
const CLEAR_CLOUD_PERCENT = 30;

export const WindowWeatherSchema = z.object({
  source: SourceMetadataSchema,
  average_cloud_cover: z.number(),
  clear_hours: z.number().describe(`Hours with total cloud cover at most ${CLEAR_CLOUD_PERCENT}%`),
  hours_forecast: z.number(),
  cloud_unit: z.literal('%'),
  hours: z.array(
    z.object({
      time: z.string(),
      cloud_area_fraction: z.number().optional(),
      cloud_area_fraction_high: z.number().optional(),
      fog_area_fraction: z.number().optional(),
    })
  ),
  notes: z.array(z.string()).optional(),
});

export type WindowWeather = z.infer<typeof WindowWeatherSchema>;

/**
 * MET cloud forecast for a window, or undefined when MET has no forecast
 * for it (e.g. more than about 10 days ahead).
 */
export async function cloudsForWindow(
  location: { lat: number; lon: number },
  window: { from: Date; to: Date },
  proxyClient: ProxyClient
): Promise<WindowWeather | undefined> {
  const result = await handleLocationForecast(
    {
      location,
      timeWindow: { from: window.from.toISOString(), to: window.to.toISOString() },
      resolution: 'hourly',
      includeProbabilistic: false,
      language: 'en',
    },
    proxyClient
  );
  if (result.isError) return undefined;

  const forecast = result.structuredContent as LocationForecastOutput;
  const hours = forecast.hours.map((h) => ({
    time: h.time,
    cloud_area_fraction: h.cloud_area_fraction,
    cloud_area_fraction_high: h.cloud_area_fraction_high,
    fog_area_fraction: h.fog_area_fraction,
  }));
  const clouds = hours
    .map((h) => h.cloud_area_fraction)
    .filter((c): c is number => c !== undefined);
  if (clouds.length === 0) return undefined;

  return {
    source: forecast.source,
    average_cloud_cover: Math.round(clouds.reduce((a, b) => a + b, 0) / clouds.length),
    clear_hours: clouds.filter((c) => c <= CLEAR_CLOUD_PERCENT).length,
    hours_forecast: clouds.length,
    cloud_unit: '%',
    hours,
    notes: forecast.notes,
  };
}

export function describeWeather(weather: WindowWeather | undefined): string {
  if (!weather) return 'No MET cloud forecast for this window yet (more than about 10 days ahead).';
  return `MET cloud forecast: average ${weather.average_cloud_cover}% cloud, ${weather.clear_hours} of ${weather.hours_forecast} forecast hours clear.`;
}
