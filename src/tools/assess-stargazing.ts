/**
 * Assess Stargazing Window Tool
 * Rates each dark hour for observing with a telescope, based on darkness
 * (computed sun position), the moon (MET Sunrise 3.0) and clouds, fog,
 * dew and wind (MET Locationforecast 2.0).
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ProxyClient } from '../domain/proxy-client.js';
import { buildSourceMetadata } from '../domain/attribution.js';
import { buildToolResponse, buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError } from '../domain/error-handler.js';
import { logger } from '../domain/logger.js';
import {
  CoordinateSchema,
  TimeWindowSchema,
  LanguageSchema,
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
import { fetchAlertsForAssessment } from './alerts.js';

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
  moon_up: z.boolean(),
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

export interface StargazingWindow {
  from: string;
  to: string;
  duration_hours: number;
  rating: StargazingRatingType;
}

/**
 * MET Sunrise 3.0 moon response (times in UTC with offset=+00:00).
 * Rise/set times are null on days when the moon doesn't rise or set.
 */
interface MetMoonResponse {
  properties: {
    moonrise: { time: string | null };
    moonset: { time: string | null };
    high_moon: { time: string; disc_centre_elevation: number; visible: boolean };
    low_moon: { time: string; disc_centre_elevation: number; visible: boolean };
    moonphase: number;
  };
}

export interface MoonDay {
  date: string;
  rise: Date | null;
  set: Date | null;
  upAllDay: boolean;
  phase: number;
}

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

/** Fetch MET moon data for each UTC date */
async function fetchMoonDays(
  dates: string[],
  lat: number,
  lon: number,
  proxyClient: ProxyClient
): Promise<MoonDay[]> {
  const days: MoonDay[] = [];

  // Sequential to stay within the proxy's rate limit
  for (const date of dates) {
    const params = new URLSearchParams({
      lat: lat.toString(),
      lon: lon.toString(),
      date,
      offset: '+00:00',
    });
    const response = await proxyClient.fetch<MetMoonResponse>(
      `/weatherapi/sunrise/3.0/moon?${params.toString()}`
    );
    const p = response.data.properties;
    days.push({
      date,
      rise: p.moonrise.time ? new Date(p.moonrise.time) : null,
      set: p.moonset.time ? new Date(p.moonset.time) : null,
      upAllDay: p.low_moon.visible,
      phase: p.moonphase,
    });
  }

  return days;
}

/**
 * Whether the moon is above the horizon at a time: the latest rise or set
 * before it decides. Days without rise or set fall back to MET's
 * visibility flags.
 */
export function isMoonUp(time: Date, days: MoonDay[]): boolean {
  const events = days
    .flatMap((d) => [
      ...(d.rise ? [{ time: d.rise, up: true }] : []),
      ...(d.set ? [{ time: d.set, up: false }] : []),
    ])
    .sort((a, b) => a.time.getTime() - b.time.getTime());

  const before = events.filter((e) => e.time <= time);
  if (before.length > 0) return before[before.length - 1].up;

  const after = events.find((e) => e.time > time);
  if (after) return !after.up; // Next event is a set → up now

  const day = days.find((d) => d.date === utcDate(time)) ?? days[0];
  return day ? day.upAllDay : false;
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
  proxyClient: ProxyClient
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
    const moonDays = await fetchMoonDays(moonDates, lat, lon, proxyClient);

    // Rate each dark hour
    const slots: StargazingSlot[] = [];
    for (const hour of forecast.hours) {
      const time = new Date(hour.time);
      const elevation = sunElevation(time, lat, lon);
      const darkness = darknessLevel(elevation);
      if (!isDarkEnough(darkness, input.target)) continue;

      const moonDay =
        moonDays.find((d) => d.date === utcDate(time)) ?? moonDays[0];
      const illumination = Math.round(moonIllumination(moonDay?.phase ?? 0) * 100);
      const moonUp = isMoonUp(time, moonDays);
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
    if (hasCoarseData) {
      notes.push(
        'Beyond about 2.5 days the forecast is 6-hourly, so only some dark hours are rated and fog and gusts are not available.'
      );
    }

    const forecastSource = buildSourceMetadata('Locationforecast 2.0', {
      cached: forecast.source.cached,
      ageSeconds: forecast.source.ageSeconds,
    });

    const output = {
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
      notes,
      summary: [
        generateSummary(input.target, nights, bestWindows),
        ...warnings.summaryLines,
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

    if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
      return buildErrorResponse(error as Parameters<typeof buildErrorResponse>[0]);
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
