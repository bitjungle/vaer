/**
 * Visible Objects Tool ("what's up tonight")
 * Planets, the Moon and Messier objects well placed during a night, ranked
 * for observing (vaer-sky: Skyfield), together with MET's cloud forecast
 * for the same hours.
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { ProxyClient } from '../domain/proxy-client.js';
import { SkyClient } from '../domain/sky-client.js';
import { buildToolResponse, buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError, isWeatherError } from '../domain/error-handler.js';
import { logger } from '../domain/logger.js';
import { findDarkWindow, type DarkWindow } from '../domain/astronomy.js';
import { resolveTimeWindow } from '../domain/time-window.js';
import {
  CoordinateSchema,
  LanguageSchema,
  SourceMetadataSchema,
  TimeWindowSchema,
} from '../domain/schemas/common.js';
import {
  SKY_SOURCE,
  DarkWindowSchema,
  WindowWeatherSchema,
  cloudsForWindow,
  darknessNote,
  describeWeather,
  serializeDarkWindow,
} from './sky-common.js';

const MAX_WINDOW_HOURS = 24;

export const SkyVisibleInputSchema = z.object({
  location: CoordinateSchema,
  timeWindow: TimeWindowSchema.describe(
    "Optional, at most 24 hours. Default: tonight's darkness (astronomical if it gets that dark, otherwise nautical or civil twilight on bright Nordic nights)."
  ),
  minAltitude: z
    .number()
    .min(0)
    .max(89)
    .default(25)
    .describe('Minimum altitude in degrees an object must reach (default 25)'),
  maxMagnitude: z
    .number()
    .max(15)
    .default(9)
    .describe('Faintest deep-sky magnitude to include (default 9; planets are always included)'),
  limit: z.number().int().min(1).max(50).default(15),
  language: LanguageSchema,
});

export type SkyVisibleInput = z.infer<typeof SkyVisibleInputSchema>;

export const VisibleObjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['planet', 'moon', 'deep_sky']),
  type: z.string().describe('e.g. planet, galaxy, open cluster, globular cluster, planetary nebula'),
  magnitude: z.number().nullable(),
  max_altitude: z.number(),
  max_altitude_time: z.string(),
  direction_at_max: z.string().describe('Compass direction at highest point (N, NE, E, ...)'),
  above_min_from: z.string(),
  above_min_to: z.string(),
  moon_separation: z.number().nullable().describe('Angle to the Moon at highest point (degrees)'),
  constellation: z.string().nullable().optional(),
  common_name: z.string().nullable().optional(),
});

export type VisibleObject = z.infer<typeof VisibleObjectSchema>;

export const SkyVisibleOutputSchema = z.object({
  source: SourceMetadataSchema,
  location: z.object({ lat: z.number(), lon: z.number() }),
  window: DarkWindowSchema,
  objects: z.array(VisibleObjectSchema),
  weather: WindowWeatherSchema.optional().describe('MET cloud forecast for the window, when available'),
  notes: z.array(z.string()),
  summary: z.string(),
});

export type SkyVisibleOutput = z.infer<typeof SkyVisibleOutputSchema>;

/** Objects reaching minAltitude in a window, from the sky service */
export async function fetchVisibleObjects(
  skyClient: SkyClient,
  location: { lat: number; lon: number },
  window: { from: Date; to: Date },
  options: { minAltitude: number; maxMagnitude: number; limit: number }
): Promise<VisibleObject[]> {
  const { objects } = await skyClient.postJson<{ objects: VisibleObject[] }>('/visible', {
    lat: location.lat,
    lon: location.lon,
    start: window.from.toISOString(),
    end: window.to.toISOString(),
    min_altitude: options.minAltitude,
    max_magnitude: options.maxMagnitude,
    limit: options.limit,
  });
  return objects;
}

export function describeObject(o: VisibleObject): string {
  const label = o.common_name ? `${o.name} (${o.common_name})` : o.name;
  return `${label}: max ${Math.round(o.max_altitude)}° ${o.direction_at_max} at ${o.max_altitude_time.slice(11, 16)}`;
}

function resolveWindow(input: SkyVisibleInput): DarkWindow {
  if (!input.timeWindow) {
    return findDarkWindow(input.location.lat, input.location.lon, new Date());
  }
  const resolved = resolveTimeWindow(input.timeWindow);
  const from = new Date(resolved.from);
  const to = new Date(resolved.to);
  if (to.getTime() - from.getTime() > MAX_WINDOW_HOURS * 3600 * 1000) {
    throw createWeatherError('INVALID_INPUT', `The time window can be at most ${MAX_WINDOW_HOURS} hours.`);
  }
  // Darkness of the given window: the darkest level found in it
  const dark = findDarkWindow(input.location.lat, input.location.lon, from, (to.getTime() - from.getTime()) / 3600000);
  return { from, to, darkness: dark.from < to ? dark.darkness : 'none' };
}

/**
 * Faintest useful deep-sky magnitude for a darkness level: on bright Nordic
 * nights faint galaxies and nebulae are lost in the twilight.
 */
const MAGNITUDE_LIMIT_BY_DARKNESS: Record<DarkWindow['darkness'], number> = {
  astronomical: 15,
  nautical: 6,
  civil: 4,
  none: 4,
};

/**
 * Visible Objects Tool Handler
 */
export async function handleSkyVisible(
  input: SkyVisibleInput,
  skyClient: SkyClient,
  proxyClient: ProxyClient
): Promise<CallToolResult> {
  try {
    const window = resolveWindow(input);
    const maxMagnitude = Math.min(input.maxMagnitude, MAGNITUDE_LIMIT_BY_DARKNESS[window.darkness]);
    const [objects, weather] = await Promise.all([
      fetchVisibleObjects(skyClient, input.location, window, { ...input, maxMagnitude }),
      cloudsForWindow(input.location, window, proxyClient),
    ]);

    const magnitudeNote =
      maxMagnitude < input.maxMagnitude
        ? `Deep-sky objects limited to magnitude ${maxMagnitude} because of the bright sky.`
        : undefined;
    const notes = [darknessNote(window), magnitudeNote, ...(weather?.notes ?? [])].filter(
      (n): n is string => Boolean(n)
    );

    const range = `${window.from.toISOString().slice(0, 16)}–${window.to.toISOString().slice(11, 16)} UTC`;
    const summary = [
      `Visible ${range} (${window.darkness} darkness), above ${input.minAltitude}°:`,
      ...(objects.length > 0
        ? objects.map((o) => `- ${describeObject(o)}`)
        : ['- Nothing above the minimum altitude.']),
      describeWeather(weather),
      ...notes,
    ].join('\n');

    const output: SkyVisibleOutput = {
      source: { ...SKY_SOURCE },
      location: { lat: input.location.lat, lon: input.location.lon },
      window: serializeDarkWindow(window),
      objects,
      weather,
      notes,
      summary,
    };

    logger.info('Sky visible objects tool completed', {
      location: input.location,
      objects: objects.length,
      darkness: window.darkness,
    });

    return buildToolResponse(output, summary);
  } catch (error) {
    logger.error('Sky visible objects tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });
    if (isWeatherError(error)) {
      return buildErrorResponse(error);
    }
    return buildErrorResponse(
      createWeatherError('INTERNAL_ERROR', 'An unexpected error occurred while finding visible objects.', {
        error: error instanceof Error ? error.message : String(error),
      })
    );
  }
}
