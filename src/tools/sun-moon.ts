/**
 * Sun and Moon Tool
 * Sun and moon for any place and dates, beyond the forecast range:
 * sunrise, sunset, twilight and darkness (computed sun position), and
 * moonrise, moonset and phase (MET Sunrise 3.0). For planning dark-sky
 * trips around the new moon, and for daylight questions.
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
  LanguageSchema,
  SourceMetadataSchema,
} from '../domain/schemas/common.js';
import {
  sunElevation,
  findSunCrossings,
  approxSolarNoon,
  moonIllumination,
  moonPhaseName,
  SUN_ALTITUDE,
} from '../domain/astronomy.js';
import { fetchMoonDays, isMoonUp, type MoonDay } from '../domain/moon.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const MAX_DAYS = 31;

export const SunMoonInputSchema = z.object({
  location: CoordinateSchema,
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .optional()
    .describe('First date (YYYY-MM-DD, UTC). Default: today.'),
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_DAYS)
    .default(7)
    .describe(`Number of days (1-${MAX_DAYS}, default 7)`),
  language: LanguageSchema,
});

export type SunMoonInput = z.infer<typeof SunMoonInputSchema>;

const MoonPhaseNameSchema = z.enum([
  'new_moon',
  'waxing_crescent',
  'first_quarter',
  'waxing_gibbous',
  'full_moon',
  'waning_gibbous',
  'last_quarter',
  'waning_crescent',
]);

export const SunMoonDaySchema = z.object({
  date: z.string().describe('UTC date (YYYY-MM-DD)'),
  sun_status: z.enum(['normal', 'midnight_sun', 'polar_night']),
  sunrise: z.string().nullable(),
  sunset: z.string().nullable(),
  day_length_hours: z.number(),
  solar_noon_elevation: z.number(),
  solar_noon_elevation_unit: z.literal('degrees'),
  civil_dawn: z.string().nullable(),
  civil_dusk: z.string().nullable(),
  nautical_dawn: z.string().nullable(),
  nautical_dusk: z.string().nullable(),
  astronomical_dawn: z.string().nullable(),
  astronomical_dusk: z.string().nullable(),
  dark_night: z
    .object({
      from: z.string(),
      to: z.string(),
      hours: z.number(),
      moon_free_hours: z.number().describe('Part of the darkness with the moon below the horizon'),
    })
    .nullable()
    .describe('Astronomical darkness (sun below -18°) in the night starting this evening, if any'),
  moonrise: z.string().nullable(),
  moonset: z.string().nullable(),
  moon_phase: MoonPhaseNameSchema,
  moon_phase_degrees: z.number(),
  moon_illumination: z.number(),
  moon_illumination_unit: z.literal('%'),
});

export type SunMoonDay = z.infer<typeof SunMoonDaySchema>;

export const MoonPhaseEventSchema = z.object({
  phase: z.enum(['new_moon', 'first_quarter', 'full_moon', 'last_quarter']),
  approximate_time: z.string().describe('Interpolated from daily phase angles; within a few hours'),
});

export type MoonPhaseEvent = z.infer<typeof MoonPhaseEventSchema>;

export const SunMoonOutputSchema = z.object({
  source: SourceMetadataSchema,
  location: z.object({ lat: z.number(), lon: z.number() }),
  days: z.array(SunMoonDaySchema),
  moon_phases: z.array(MoonPhaseEventSchema),
  notes: z.array(z.string()),
  summary: z.string(),
});

export type SunMoonOutput = z.infer<typeof SunMoonOutputSchema>;

const PRINCIPAL_PHASES: Array<{ angle: number; phase: MoonPhaseEvent['phase'] }> = [
  { angle: 0, phase: 'new_moon' },
  { angle: 90, phase: 'first_quarter' },
  { angle: 180, phase: 'full_moon' },
  { angle: 270, phase: 'last_quarter' },
];

function addDays(date: string, days: number): string {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function round(value: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Principal moon phases between consecutive days, interpolated from MET's
 * daily phase angle (the moon moves about 12° a day, so the time is
 * approximate, within a few hours).
 */
export function findPrincipalPhases(days: MoonDay[]): MoonPhaseEvent[] {
  const events: MoonPhaseEvent[] = [];
  for (let i = 1; i < days.length; i++) {
    const before = days[i - 1].phase;
    const after = days[i].phase < before ? days[i].phase + 360 : days[i].phase;
    for (const { angle, phase } of PRINCIPAL_PHASES) {
      for (const target of [angle, angle + 360]) {
        if (target > before && target <= after) {
          const fraction = (target - before) / (after - before);
          const time = new Date(
            new Date(`${days[i - 1].date}T00:00:00Z`).getTime() + fraction * DAY_MS
          );
          events.push({ phase, approximate_time: time.toISOString() });
        }
      }
    }
  }
  return events;
}

/** Hours in [from, to) with the moon below the horizon, in 10-minute steps */
function moonFreeHours(from: Date, to: Date, moonDays: MoonDay[]): number {
  const step = 10 * MINUTE_MS;
  let free = 0;
  for (let t = from.getTime(); t < to.getTime(); t += step) {
    if (!isMoonUp(new Date(t + step / 2), moonDays)) {
      free += Math.min(step, to.getTime() - t);
    }
  }
  return round(free / HOUR_MS);
}

function describeDay(
  date: string,
  lat: number,
  lon: number,
  moonDays: MoonDay[]
): SunMoonDay {
  const noon = approxSolarNoon(date, lon);
  // The solar day: solar midnight to solar midnight
  const dayStart = new Date(noon.getTime() - DAY_MS / 2);
  const dayEnd = new Date(noon.getTime() + DAY_MS / 2);

  const crossing = (altitude: number, direction: 'rising' | 'setting') =>
    findSunCrossings(dayStart, dayEnd, lat, lon, altitude)
      .find((c) => c.direction === direction)
      ?.time.toISOString() ?? null;

  const sunrise = crossing(SUN_ALTITUDE.horizon, 'rising');
  const sunset = crossing(SUN_ALTITUDE.horizon, 'setting');
  const noonElevation = sunElevation(noon, lat, lon);
  const sunUpAtNoon = noonElevation > SUN_ALTITUDE.horizon;

  let sunStatus: SunMoonDay['sun_status'] = 'normal';
  let dayLength = 0;
  if (sunrise && sunset) {
    dayLength = (new Date(sunset).getTime() - new Date(sunrise).getTime()) / HOUR_MS;
  } else if (!sunrise && !sunset) {
    sunStatus = sunUpAtNoon ? 'midnight_sun' : 'polar_night';
    dayLength = sunUpAtNoon ? 24 : 0;
  } else if (sunset) {
    dayLength = (new Date(sunset).getTime() - dayStart.getTime()) / HOUR_MS;
  } else if (sunrise) {
    dayLength = (dayEnd.getTime() - new Date(sunrise).getTime()) / HOUR_MS;
  }

  // Tonight: from this solar noon to the next
  const nightEnd = new Date(noon.getTime() + DAY_MS);
  const astro = findSunCrossings(noon, nightEnd, lat, lon, SUN_ALTITUDE.astronomical);
  const dusk = astro.find((c) => c.direction === 'setting')?.time;
  const dawn = astro.find((c) => c.direction === 'rising')?.time;
  let darkNight: SunMoonDay['dark_night'] = null;
  if (dusk || dawn || sunElevation(noon, lat, lon) <= SUN_ALTITUDE.astronomical) {
    const from = dusk ?? noon;
    const to = dawn && (!dusk || dawn > dusk) ? dawn : nightEnd;
    darkNight = {
      from: from.toISOString(),
      to: to.toISOString(),
      hours: round((to.getTime() - from.getTime()) / HOUR_MS),
      moon_free_hours: moonFreeHours(from, to, moonDays),
    };
  }

  const moonDay = moonDays.find((d) => d.date === date);
  const phase = moonDay?.phase ?? 0;

  return {
    date,
    sun_status: sunStatus,
    sunrise,
    sunset,
    day_length_hours: round(dayLength),
    solar_noon_elevation: round(noonElevation),
    solar_noon_elevation_unit: 'degrees',
    civil_dawn: crossing(SUN_ALTITUDE.civil, 'rising'),
    civil_dusk: crossing(SUN_ALTITUDE.civil, 'setting'),
    nautical_dawn: crossing(SUN_ALTITUDE.nautical, 'rising'),
    nautical_dusk: crossing(SUN_ALTITUDE.nautical, 'setting'),
    astronomical_dawn: crossing(SUN_ALTITUDE.astronomical, 'rising'),
    astronomical_dusk: crossing(SUN_ALTITUDE.astronomical, 'setting'),
    dark_night: darkNight,
    moonrise: moonDay?.rise?.toISOString() ?? null,
    moonset: moonDay?.set?.toISOString() ?? null,
    moon_phase: moonPhaseName(phase),
    moon_phase_degrees: round(phase),
    moon_illumination: Math.round(moonIllumination(phase) * 100),
    moon_illumination_unit: '%',
  };
}

const hhmm = (iso: string | null) => (iso ? iso.slice(11, 16) : '-');

function generateSummary(days: SunMoonDay[], phases: MoonPhaseEvent[]): string {
  const lines = [`Sun and moon, ${days[0].date} to ${days[days.length - 1].date} (times UTC):`];
  for (const d of days) {
    const sun =
      d.sun_status === 'normal'
        ? `sunrise ${hhmm(d.sunrise)}, sunset ${hhmm(d.sunset)}`
        : d.sun_status.replace('_', ' ');
    const dark = d.dark_night
      ? `dark ${hhmm(d.dark_night.from)}-${hhmm(d.dark_night.to)} (${d.dark_night.moon_free_hours} of ${d.dark_night.hours} h moon-free)`
      : 'no astronomical darkness';
    lines.push(
      `- ${d.date}: ${sun}; ${dark}; moon ${d.moon_phase.replace('_', ' ')} ${d.moon_illumination}%`
    );
  }
  if (phases.length > 0) {
    lines.push(
      'Moon phases: ' +
        phases.map((p) => `${p.phase.replace('_', ' ')} ~${p.approximate_time.slice(0, 13)}h`).join(', ')
    );
  }
  return lines.join('\n');
}

/**
 * Sun and Moon Tool Handler
 */
export async function handleSunMoon(
  input: SunMoonInput,
  proxyClient: ProxyClient
): Promise<CallToolResult> {
  try {
    const { lat, lon } = input.location;
    const startDate = input.startDate ?? new Date().toISOString().slice(0, 10);
    if (Number.isNaN(new Date(`${startDate}T00:00:00Z`).getTime())) {
      return buildErrorResponse(
        createWeatherError('INVALID_INPUT', `Invalid startDate: ${startDate}`)
      );
    }

    const dates = Array.from({ length: input.days }, (_, i) => addDays(startDate, i));
    // One extra day so the last night's moon and phase changes are known
    const { days: moonDays, cache } = await fetchMoonDays(
      [...dates, addDays(startDate, input.days)],
      lat,
      lon,
      proxyClient
    );

    const days = dates.map((date) => describeDay(date, lat, lon, moonDays));
    const phases = findPrincipalPhases(moonDays);

    const output: SunMoonOutput = {
      source: buildSourceMetadata('Sunrise 3.0', cache),
      location: { lat, lon },
      days,
      moon_phases: phases,
      notes: [
        'Moon data from MET Sunrise 3.0. Sun times and twilight are computed from the sun position (MET has no twilight times); accurate to about a minute.',
        'dark_night is the astronomical darkness (sun below -18°) in the night starting that evening; moon_free_hours is the part with the moon below the horizon.',
      ],
      summary: generateSummary(days, phases),
    };

    logger.info('Sun and moon tool completed', {
      location: input.location,
      startDate,
      days: input.days,
    });

    return buildToolResponse(output, output.summary);
  } catch (error) {
    logger.error('Sun and moon tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });

    if (isWeatherError(error)) {
      return buildErrorResponse(error);
    }

    return buildErrorResponse(
      createWeatherError(
        'INTERNAL_ERROR',
        'An unexpected error occurred while computing sun and moon data.',
        { error: error instanceof Error ? error.message : String(error) }
      )
    );
  }
}
