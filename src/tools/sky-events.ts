/**
 * Sky Events Tool
 * Astronomical events for a place and period (vaer-sky: Skyfield): new and
 * full moons, lunar eclipses, planet oppositions, greatest elongations of
 * Mercury and Venus, and meteor shower peaks, each marked as observable or
 * not from the place. Events within MET's forecast range get the cloud
 * forecast for that night.
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { ProxyClient } from '../domain/proxy-client.js';
import { SkyClient } from '../domain/sky-client.js';
import { buildToolResponse, buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError, isWeatherError } from '../domain/error-handler.js';
import { logger } from '../domain/logger.js';
import { findDarkWindow } from '../domain/astronomy.js';
import { CoordinateSchema, LanguageSchema, SourceMetadataSchema } from '../domain/schemas/common.js';
import { SKY_SOURCE, WindowWeatherSchema, cloudsForWindow, type WindowWeather } from './sky-common.js';

const DAY_MS = 24 * 3600 * 1000;
/** Events closer than this get a MET cloud forecast (Locationforecast reaches about 10 days) */
const FORECAST_DAYS = 9;

export const SkyEventsInputSchema = z.object({
  location: CoordinateSchema,
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .optional()
    .describe('First date (YYYY-MM-DD, UTC). Default: today.'),
  days: z.number().int().min(1).max(400).default(60).describe('Number of days (1-400, default 60)'),
  onlyObservable: z
    .boolean()
    .default(true)
    .describe('Leave out events that cannot be seen from the location (default true); moon phases are always included'),
  language: LanguageSchema,
});

export type SkyEventsInput = z.infer<typeof SkyEventsInputSchema>;

export const SkyEventSchema = z.object({
  type: z.enum(['new_moon', 'full_moon', 'lunar_eclipse', 'opposition', 'greatest_elongation', 'meteor_shower']),
  time: z.string(),
  title: z.string(),
  details: z.record(z.string(), z.unknown()),
  visible_from_location: z.boolean().optional(),
  night_weather: WindowWeatherSchema.optional().describe('MET cloud forecast for the night of the event'),
});

export type SkyEvent = z.infer<typeof SkyEventSchema>;

export const SkyEventsOutputSchema = z.object({
  source: SourceMetadataSchema,
  location: z.object({ lat: z.number(), lon: z.number() }),
  range: z.object({ from: z.string(), to: z.string() }),
  events: z.array(SkyEventSchema),
  notes: z.array(z.string()),
  summary: z.string(),
});

export type SkyEventsOutput = z.infer<typeof SkyEventsOutputSchema>;

/** MET cloud forecast for the dark period nearest an event */
async function nightWeather(
  location: { lat: number; lon: number },
  eventTime: Date,
  proxyClient: ProxyClient
): Promise<WindowWeather | undefined> {
  const night = findDarkWindow(location.lat, location.lon, new Date(eventTime.getTime() - DAY_MS / 2), 30);
  return cloudsForWindow(location, night, proxyClient);
}

/**
 * Sky Events Tool Handler
 */
export async function handleSkyEvents(
  input: SkyEventsInput,
  skyClient: SkyClient,
  proxyClient: ProxyClient
): Promise<CallToolResult> {
  try {
    const startDate = input.startDate ?? new Date().toISOString().slice(0, 10);
    const from = new Date(`${startDate}T00:00:00Z`);
    if (Number.isNaN(from.getTime())) {
      throw createWeatherError('INVALID_INPUT', `Invalid startDate: ${startDate}`);
    }
    const to = new Date(from.getTime() + input.days * DAY_MS);

    const { events: all } = await skyClient.postJson<{ events: SkyEvent[] }>('/events', {
      lat: input.location.lat,
      lon: input.location.lon,
      start: from.toISOString(),
      end: to.toISOString(),
    });

    const events = input.onlyObservable
      ? all.filter((e) => e.visible_from_location !== false)
      : all;

    // Cloud forecast for events in the next days (sequential: few calls,
    // and the proxy caches the forecast)
    const forecastLimit = Date.now() + FORECAST_DAYS * DAY_MS;
    for (const event of events) {
      const time = new Date(event.time);
      if (event.type === 'new_moon' || event.type === 'full_moon') continue;
      if (time.getTime() < Date.now() - DAY_MS || time.getTime() > forecastLimit) continue;
      event.night_weather = await nightWeather(input.location, time, proxyClient);
    }

    const notes = [
      'Times are UTC. Meteor shower peaks are approximate (IMO calendar) and can shift by hours.',
    ];
    if (input.onlyObservable && all.length > events.length) {
      notes.push(`${all.length - events.length} event(s) not observable from this location were left out.`);
    }

    const lines = events.map((e) => {
      const weather = e.night_weather
        ? ` — clouds ${e.night_weather.average_cloud_cover}%, ${e.night_weather.clear_hours} clear hours`
        : '';
      return `- ${e.time.slice(0, 16)}: ${e.title}${weather}`;
    });
    const summary = [
      `Sky events ${startDate} to ${to.toISOString().slice(0, 10)}${input.onlyObservable ? ' (observable from this location)' : ''}:`,
      ...(lines.length > 0 ? lines : ['- None.']),
    ].join('\n');

    const output: SkyEventsOutput = {
      source: { ...SKY_SOURCE },
      location: { lat: input.location.lat, lon: input.location.lon },
      range: { from: from.toISOString(), to: to.toISOString() },
      events,
      notes,
      summary,
    };

    logger.info('Sky events tool completed', { location: input.location, events: events.length });
    return buildToolResponse(output, summary);
  } catch (error) {
    logger.error('Sky events tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });
    if (isWeatherError(error)) {
      return buildErrorResponse(error);
    }
    return buildErrorResponse(
      createWeatherError('INTERNAL_ERROR', 'An unexpected error occurred while finding sky events.', {
        error: error instanceof Error ? error.message : String(error),
      })
    );
  }
}
