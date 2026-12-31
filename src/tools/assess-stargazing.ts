/**
 * Assess Stargazing Window Tool
 * Rates each dark hour for observing with a telescope, based on darkness
 * (computed sun position), the moon (MET Sunrise 3.0) and clouds, fog,
 * dew and wind (MET Locationforecast 2.0).
 */

import { z } from 'zod';
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ProxyClient } from '../domain/proxy-client.js';
import { buildSourceMetadata } from '../domain/attribution.js';
import { buildToolResponse, buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError, isWeatherError } from '../domain/error-handler.js';
import { logger } from '../domain/logger.js';
import {
  CoordinateSchema,
  TimeWindowSchema,
  LanguageSchema,
  SourceMetadataSchema,
  ResolvedTimeWindowSchema,
} from '../domain/schemas/common.js';
import { resolveTimeWindow } from '../domain/time-window.js';
import {
  sunElevation,
  darknessLevel,
  findSunCrossings,
  approxSolarNoon,
  moonIllumination,
  moonPhaseName,
  SUN_ALTITUDE,
  type DarknessLevel,
} from '../domain/astronomy.js';
import {
  handleLocationForecast,
  type LocationForecastInput,
  type WeatherPoint,
} from './location-forecast.js';
import { AssessmentAlertSchema, fetchAlertsForAssessment } from './alerts.js';
import { fetchMoonDays, isMoonUp } from '../domain/moon.js';
import { SkyClient } from '../domain/sky-client.js';
import { VisibleObjectSchema, fetchVisibleObjects, describeObject, type VisibleObject } from './sky-visible.js';

/** A moon lower than this barely brightens the sky */
const MOON_LOW_ALTITUDE = 5;
/** Targets listed for the best window */
const MAX_TARGETS = 8;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Observing target. Deep sky needs full darkness, no moonlight and good
 * transparency; planets and the moon tolerate twilight and moonlight.
 */
export const StargazingTarget = z.enum(['deep_sky', 'planets_moon']);
export type StargazingTargetType = z.infer<typeof StargazingTarget>;

export const AssessStargazingInputSchema = z.object({
  location: CoordinateSchema,
  target: StargazingTarget.default('deep_sky').describe(
    'deep_sky (galaxies, nebulae: needs astronomical darkness and no moon) or planets_moon (tolerates twilight and moonlight)'
  ),
  timeWindow: TimeWindowSchema,
  language: LanguageSchema,
});

export type AssessStargazingInput = z.infer<typeof AssessStargazingInputSchema>;

export const StargazingRating = z.enum(['excellent', 'good', 'fair', 'poor']);
export type StargazingRatingType = z.infer<typeof StargazingRating>;

const RATING_ORDER: StargazingRatingType[] = ['excellent', 'good', 'fair', 'poor'];

export const StargazingSlotSchema = z.object({
  time: z.string().datetime(),
  rating: StargazingRating,
  darkness: z.enum([
    'nautical_twilight',
    'astronomical_twilight',
    'astronomical_night',
  ]),
  sun_elevation: z.number(),
  sun_elevation_unit: z.literal('degrees'),
  moon_up: z.boolean().describe('Moon high enough to brighten the sky (above 5° when its altitude is known)'),
  moon_altitude: z.number().optional().describe('Moon altitude in degrees (with the astronomy service)'),
  moon_illumination: z.number(),
  moon_illumination_unit: z.literal('%'),
  cloud_area_fraction: z.number().optional(),
  cloud_area_fraction_high: z.number().optional(),
  fog_area_fraction: z.number().optional(),
  cloud_unit: z.literal('%'),
  air_temperature: z.number(),
  dew_point_temperature: z.number().optional(),
  temperature_unit: z.literal('C'),
  dew_risk: z.boolean(),
  wind_speed: z.number(),
  wind_speed_of_gust: z.number().optional(),
  wind_speed_unit: z.literal('m/s'),
  reasons: z.array(z.string()),
});

export type StargazingSlot = z.infer<typeof StargazingSlotSchema>;

export const StargazingNightSchema = z.object({
  night_of: z.string().describe('Date of the evening (UTC date at local solar noon)'),
  sunset: z.string().nullable(),
  sunrise: z.string().nullable(),
  astronomical_dusk: z.string().nullable(),
  astronomical_dawn: z.string().nullable(),
  astronomical_darkness: z.boolean(),
  lowest_sun_elevation: z.number(),
  moonrise: z.string().nullable(),
  moonset: z.string().nullable(),
  moon_phase: z.string(),
  moon_phase_degrees: z.number(),
  moon_illumination: z.number(),
  moon_illumination_unit: z.literal('%'),
  dark_hours_assessed: z.number(),
  clear_dark_hours: z.number().describe('Hours rated excellent or good'),
  best_rating: StargazingRating.nullable(),
});

export type StargazingNight = z.infer<typeof StargazingNightSchema>;

export const StargazingWindowSchema = z.object({
  from: z.string(),
  to: z.string(),
  duration_hours: z.number(),
  rating: StargazingRating,
});

export type StargazingWindow = z.infer<typeof StargazingWindowSchema>;

export const AssessStargazingOutputSchema = z.object({
  source: SourceMetadataSchema,
  location: z.object({ lat: z.number(), lon: z.number() }),
  target: StargazingTarget,
  timeWindow: ResolvedTimeWindowSchema,
  nights: z.array(StargazingNightSchema),
  slots: z.array(StargazingSlotSchema),
  bestWindows: z.array(StargazingWindowSchema).describe('Consecutive excellent/good dark hours, longest first'),
  alerts: z.array(AssessmentAlertSchema).optional(),
  targets: z
    .array(VisibleObjectSchema)
    .optional()
    .describe('What to observe in the best window: planets and Messier objects above 25° (with the astronomy service)'),
  notes: z.array(z.string()),
  summary: z.string(),
});

export type AssessStargazingOutput = z.infer<typeof AssessStargazingOutputSchema>;

/**
 * Thresholds for rating an hour. An hour gets the worst rating any
 * factor gives it.
 */
const LIMITS = {
  poor: { cloud: 60, fog: 20, precipitation: 0.1 },
  fair: { cloud: 30, highCloud: 50, moonIllumination: 50, gust: 12 },
  good: { cloud: 10, highCloud: 20, moonIllumination: 15, gust: 8 },
  /** Dew forms when the temperature is within this many °C of the dew point */
  dewSpread: 2,
  /** Cap on moon lookups (one MET call per date) */
  maxMoonDays: 12,
} as const;

function worse(a: StargazingRatingType, b: StargazingRatingType): StargazingRatingType {
  return RATING_ORDER.indexOf(a) > RATING_ORDER.indexOf(b) ? a : b;
}

function utcDate(time: Date): string {
  return time.toISOString().slice(0, 10);
}

/** Darkness levels usable for each target */
function isDarkEnough(level: DarknessLevel, target: StargazingTargetType): boolean {
  if (target === 'deep_sky') {
    return level === 'astronomical_night' || level === 'astronomical_twilight';
  }
  return level !== 'daylight' && level !== 'civil_twilight';
}

/**
 * Rate one hour. Missing values (fog and gusts beyond the hourly part of
 * the forecast) are treated as not limiting.
 */
export function rateHour(
  hour: WeatherPoint,
  darkness: DarknessLevel,
  moonUp: boolean,
  moonIlluminationPercent: number,
  target: StargazingTargetType
): { rating: StargazingRatingType; reasons: string[]; dewRisk: boolean } {
  const reasons: string[] = [];
  let rating: StargazingRatingType = 'excellent';
  const degrade = (to: StargazingRatingType, reason: string) => {
    rating = worse(rating, to);
    reasons.push(reason);
  };

  const cloud = hour.cloud_area_fraction ?? 0;
  const highCloud = hour.cloud_area_fraction_high ?? 0;
  const fog = hour.fog_area_fraction ?? 0;
  const precipitation = hour.precipitation_rate ?? 0;
  const gust = hour.wind_speed_of_gust ?? hour.wind_speed;

  // Sky conditions
  if (cloud > LIMITS.poor.cloud) degrade('poor', `Cloudy (${Math.round(cloud)}%)`);
  else if (cloud > LIMITS.fair.cloud) degrade('fair', `Partly cloudy (${Math.round(cloud)}%)`);
  else if (cloud > LIMITS.good.cloud) degrade('good', `Some cloud (${Math.round(cloud)}%)`);

  if (fog > LIMITS.poor.fog) degrade('poor', `Fog (${Math.round(fog)}%)`);
  if (precipitation > LIMITS.poor.precipitation) {
    degrade('poor', `Precipitation (${precipitation} mm/h)`);
  }

  // Thin high cloud ruins transparency for faint objects
  if (target === 'deep_sky') {
    if (highCloud > LIMITS.fair.highCloud) {
      degrade('fair', `High cloud reduces transparency (${Math.round(highCloud)}%)`);
    } else if (highCloud > LIMITS.good.highCloud) {
      degrade('good', `Some high cloud (${Math.round(highCloud)}%)`);
    }
  }

  // Darkness and moonlight
  if (target === 'deep_sky') {
    if (darkness === 'astronomical_twilight') {
      degrade('fair', 'Astronomical twilight (sky not fully dark)');
    }
    if (moonUp && moonIlluminationPercent > LIMITS.fair.moonIllumination) {
      degrade('fair', `Bright moon above the horizon (${moonIlluminationPercent}% lit)`);
    } else if (moonUp && moonIlluminationPercent > LIMITS.good.moonIllumination) {
      degrade('good', `Moon above the horizon (${moonIlluminationPercent}% lit)`);
    }
  } else if (darkness === 'nautical_twilight') {
    degrade('good', 'Nautical twilight (bright sky background)');
  }

  // Wind shakes the telescope
  if (gust > LIMITS.fair.gust) degrade('fair', `Strong gusts (${gust} m/s)`);
  else if (gust > LIMITS.good.gust) degrade('good', `Gusty (${gust} m/s)`);

  // Dew on optics doesn't change the rating, but is worth preparing for
  const dewRisk =
    hour.dew_point_temperature !== undefined &&
    hour.air_temperature - hour.dew_point_temperature <= LIMITS.dewSpread;
  if (dewRisk) {
    reasons.push(
      hour.air_temperature <= 0
        ? 'Frost likely on optics: use a dew heater or shield'
        : 'Dew likely on optics: use a dew heater or shield'
    );
  }

  if (reasons.length === 0) reasons.push('Clear, dark and calm');
  return { rating, reasons, dewRisk };
}

/** Group consecutive good-or-better hours into windows */
function findBestWindows(slots: StargazingSlot[]): StargazingWindow[] {
  const windows: StargazingWindow[] = [];
  let current: StargazingWindow | null = null;

  for (const slot of slots) {
    const clear = slot.rating === 'excellent' || slot.rating === 'good';
    const continues =
      current !== null &&
      new Date(slot.time).getTime() - new Date(current.to).getTime() <= HOUR_MS;

    if (clear && current && continues) {
      current.to = slot.time;
      current.duration_hours++;
      current.rating = worse(current.rating, slot.rating);
    } else {
      if (current) windows.push(current);
      current = clear
        ? { from: slot.time, to: slot.time, duration_hours: 1, rating: slot.rating }
        : null;
    }
  }
  if (current) windows.push(current);

  return windows.sort((a, b) => b.duration_hours - a.duration_hours);
}

function firstInRange(
  times: (Date | null)[],
  from: Date,
  to: Date
): string | null {
  const found = times
    .filter((t): t is Date => t !== null && t >= from && t < to)
    .sort((a, b) => a.getTime() - b.getTime());
  return found.length > 0 ? found[0].toISOString() : null;
}

function generateSummary(
  target: StargazingTargetType,
  nights: StargazingNight[],
  windows: StargazingWindow[]
): string {
  const lines = [
    `Stargazing assessment (${target === 'deep_sky' ? 'deep sky' : 'planets and moon'}):`,
  ];
  for (const night of nights) {
    const darkness = night.astronomical_darkness
      ? `dark ${night.astronomical_dusk?.slice(11, 16)}-${night.astronomical_dawn?.slice(11, 16)} UTC`
      : 'no astronomical darkness';
    lines.push(
      `- Night of ${night.night_of}: ${darkness}; moon ${night.moon_phase.replace('_', ' ')} (${night.moon_illumination}% lit); ` +
        `${night.clear_dark_hours} of ${night.dark_hours_assessed} dark hours clear` +
        (night.best_rating ? `, best ${night.best_rating}` : '')
    );
  }
  if (windows.length > 0) {
    const best = windows[0];
    lines.push(
      `Best window: ${best.from} to ${best.to} (${best.duration_hours} h, ${best.rating}).`
    );
  } else {
    lines.push('No clear dark windows in this period.');
  }
  return lines.join('\n');
}

/**
 * Assess Stargazing Window Tool Handler
 */
export async function handleAssessStargazing(
  input: AssessStargazingInput,
  proxyClient: ProxyClient,
  skyClient: SkyClient | null = null
): Promise<CallToolResult> {
  try {
    const { lat, lon } = input.location;
    const timeWindow = resolveTimeWindow(input.timeWindow);
    const windowFrom = new Date(timeWindow.from);
    const windowTo = new Date(timeWindow.to);

    // Forecast: clouds, fog, dew point, wind
    const forecastInput: LocationForecastInput = {
      location: input.location,
      timeWindow,
      resolution: 'hourly',
      includeProbabilistic: false,
      language: input.language,
    };
    const forecastResult = await handleLocationForecast(forecastInput, proxyClient);
    if (forecastResult.isError) return forecastResult;
    const forecast = forecastResult.structuredContent as {
      source: { cached: boolean; ageSeconds?: number };
      hours: WeatherPoint[];
      notes?: string[];
    };

    // Nights run from local solar noon to the next solar noon
    const firstNoon = approxSolarNoon(utcDate(new Date(windowFrom.getTime() - DAY_MS)), lon);
    const nightStarts: Date[] = [];
    for (let t = firstNoon.getTime(); t < windowTo.getTime(); t += DAY_MS) {
      if (t + DAY_MS > windowFrom.getTime()) nightStarts.push(new Date(t));
    }

    // Moon: one MET call per date the nights touch
    const moonDates = [
      ...new Set(
        nightStarts.flatMap((start) => [
          utcDate(start),
          utcDate(new Date(start.getTime() + DAY_MS)),
        ])
      ),
    ].slice(0, LIMITS.maxMoonDays);
    const { days: moonDays } = await fetchMoonDays(moonDates, lat, lon, proxyClient);

    // Dark hours to rate
    const darkHours = forecast.hours
      .map((hour) => {
        const elevation = sunElevation(new Date(hour.time), lat, lon);
        return { hour, elevation, darkness: darknessLevel(elevation) };
      })
      .filter(({ darkness }) => isDarkEnough(darkness, input.target));

    // Moon altitude per hour from the astronomy service, when available
    const skyNotes: string[] = [];
    let moonByTime: Map<string, { altitude: number; illumination: number }> | undefined;
    if (skyClient && darkHours.length > 0) {
      try {
        const { points } = await skyClient.postJson<{
          points: Array<{ time: string; altitude: number; illumination: number }>;
        }>('/moon', { lat, lon, times: darkHours.map(({ hour }) => hour.time) });
        moonByTime = new Map(points.map((p) => [new Date(p.time).toISOString(), p]));
      } catch {
        skyNotes.push('Astronomy service unavailable: moonlight is rated from MET moonrise/moonset only, and no targets are suggested.');
      }
    }

    // Rate each dark hour
    const slots: StargazingSlot[] = [];
    for (const { hour, elevation, darkness } of darkHours) {
      const time = new Date(hour.time);
      const moonDay =
        moonDays.find((d) => d.date === utcDate(time)) ?? moonDays[0];
      const moonPosition = moonByTime?.get(time.toISOString());
      const illumination =
        moonPosition?.illumination ?? Math.round(moonIllumination(moonDay?.phase ?? 0) * 100);
      const moonUp = moonPosition
        ? moonPosition.altitude > MOON_LOW_ALTITUDE
        : isMoonUp(time, moonDays);
      const { rating, reasons, dewRisk } = rateHour(
        hour,
        darkness,
        moonUp,
        illumination,
        input.target
      );

      slots.push({
        time: hour.time,
        rating,
        darkness: darkness as StargazingSlot['darkness'],
        sun_elevation: Math.round(elevation * 10) / 10,
        sun_elevation_unit: 'degrees',
        moon_up: moonUp,
        moon_altitude: moonPosition?.altitude,
        moon_illumination: illumination,
        moon_illumination_unit: '%',
        cloud_area_fraction: hour.cloud_area_fraction,
        cloud_area_fraction_high: hour.cloud_area_fraction_high,
        fog_area_fraction: hour.fog_area_fraction,
        cloud_unit: '%',
        air_temperature: hour.air_temperature,
        dew_point_temperature: hour.dew_point_temperature,
        temperature_unit: 'C',
        dew_risk: dewRisk,
        wind_speed: hour.wind_speed,
        wind_speed_of_gust: hour.wind_speed_of_gust,
        wind_speed_unit: 'm/s',
        reasons,
      });
    }

    // Per-night sun and moon facts
    const nights: StargazingNight[] = nightStarts.map((start) => {
      const end = new Date(start.getTime() + DAY_MS);
      const horizon = findSunCrossings(start, end, lat, lon, SUN_ALTITUDE.horizon);
      const astro = findSunCrossings(start, end, lat, lon, SUN_ALTITUDE.astronomical);
      const pick = (list: typeof horizon, direction: 'rising' | 'setting') =>
        list.find((c) => c.direction === direction)?.time.toISOString() ?? null;
      const lowest = sunElevation(new Date(start.getTime() + DAY_MS / 2), lat, lon);

      const middleDate = utcDate(new Date(start.getTime() + DAY_MS / 2));
      const moonDay = moonDays.find((d) => d.date === middleDate) ?? moonDays[0];
      const phase = moonDay?.phase ?? 0;
      const nightSlots = slots.filter(
        (s) => new Date(s.time) >= start && new Date(s.time) < end
      );
      const best = nightSlots.reduce<StargazingRatingType | null>(
        (acc, s) =>
          acc === null || RATING_ORDER.indexOf(s.rating) < RATING_ORDER.indexOf(acc)
            ? s.rating
            : acc,
        null
      );

      return {
        night_of: utcDate(start),
        sunset: pick(horizon, 'setting'),
        sunrise: pick(horizon, 'rising'),
        astronomical_dusk: pick(astro, 'setting'),
        astronomical_dawn: pick(astro, 'rising'),
        astronomical_darkness: lowest <= SUN_ALTITUDE.astronomical,
        lowest_sun_elevation: Math.round(lowest * 10) / 10,
        moonrise: firstInRange(moonDays.map((d) => d.rise), start, end),
        moonset: firstInRange(moonDays.map((d) => d.set), start, end),
        moon_phase: moonPhaseName(phase),
        moon_phase_degrees: Math.round(phase * 10) / 10,
        moon_illumination: Math.round(moonIllumination(phase) * 100),
        moon_illumination_unit: '%',
        dark_hours_assessed: nightSlots.length,
        clear_dark_hours: nightSlots.filter(
          (s) => s.rating === 'excellent' || s.rating === 'good'
        ).length,
        best_rating: best,
      };
    });

    const bestWindows = findBestWindows(slots);

    // What to observe in the best window (astronomy service, best effort)
    let targets: VisibleObject[] | undefined;
    if (skyClient && moonByTime && bestWindows.length > 0) {
      const best = bestWindows[0];
      try {
        targets = await fetchVisibleObjects(
          skyClient,
          input.location,
          // Slots are hour starts: the window lasts until the end of the last hour
          { from: new Date(best.from), to: new Date(new Date(best.to).getTime() + HOUR_MS) },
          { minAltitude: 25, maxMagnitude: input.target === 'deep_sky' ? 9 : 6, limit: MAX_TARGETS }
        );
      } catch {
        skyNotes.push('Astronomy service unavailable: no targets suggested for the best window.');
      }
    }

    // Official warnings for the same period (best effort)
    const warnings = await fetchAlertsForAssessment(
      input.location,
      input.language,
      proxyClient,
      timeWindow
    );

    const notes: string[] = [
      'Seeing (turbulence), transparency and light pollution are not forecast by MET; ratings use cloud cover, fog, moon, darkness and wind.',
    ];
    const hasCoarseData = forecast.hours.some(
      (h, i) =>
        i > 0 && new Date(h.time).getTime() - new Date(forecast.hours[i - 1].time).getTime() > HOUR_MS
    );
    if (warnings.note) notes.push(warnings.note);
    notes.push(...skyNotes);
    notes.push(...(forecast.notes ?? []));
    if (hasCoarseData) {
      notes.push(
        'Beyond about 2.5 days the forecast is 6-hourly, so only some dark hours are rated and fog and gusts are not available.'
      );
    }

    const forecastSource = buildSourceMetadata('Locationforecast 2.0', {
      cached: forecast.source.cached,
      ageSeconds: forecast.source.ageSeconds,
    });

    const output: AssessStargazingOutput = {
      source: {
        ...forecastSource,
        product: 'Locationforecast 2.0, Sunrise 3.0',
      },
      location: { lat, lon },
      target: input.target,
      timeWindow,
      nights,
      slots,
      bestWindows,
      alerts: warnings.alerts,
      targets,
      notes,
      summary: [
        generateSummary(input.target, nights, bestWindows),
        ...(targets && targets.length > 0
          ? ['Targets in the best window:', ...targets.map((t) => `- ${describeObject(t)}`)]
          : []),
        ...warnings.summaryLines,
        ...(forecast.notes ?? []),
      ].join('\n'),
    };

    logger.info('Assess stargazing tool completed', {
      location: input.location,
      target: input.target,
      darkSlots: slots.length,
      bestWindows: bestWindows.length,
    });

    return buildToolResponse(output, output.summary);
  } catch (error) {
    logger.error('Assess stargazing tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });

    if (isWeatherError(error)) {
      return buildErrorResponse(error);
    }

    return buildErrorResponse(
      createWeatherError(
        'INTERNAL_ERROR',
        'An unexpected error occurred while assessing stargazing conditions.',
        { error: error instanceof Error ? error.message : String(error) }
      )
    );
  }
}
