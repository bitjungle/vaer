/**
 * Time window resolution shared by the weather tools.
 *
 * Turns the optional `timeWindow` input (preset or absolute from/to) into an
 * absolute UTC window, and helps tools report when no data falls inside it.
 */

import { createWeatherError } from './error-handler.js';
import type { WeatherError } from './types.js';
import type {
  TimeWindow,
  TimeWindowPresetType,
} from './schemas/common.js';

const HOUR_MS = 60 * 60 * 1000;

/** Window length used when nothing, or only `from`, is given */
export const DEFAULT_WINDOW_HOURS = 48;

const PRESET_HOURS: Record<TimeWindowPresetType, number> = {
  next_24h: 24,
  next_48h: 48,
  next_7d: 7 * 24,
  full_available: 10 * 24, // Longest MET forecast is about 10 days
};

/** Absolute time window as UTC ISO 8601 strings */
export interface ResolvedTimeWindow {
  from: string;
  to: string;
}

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * HOUR_MS);
}

/**
 * Resolve a requested time window to absolute UTC times.
 *
 * - `from` and/or `to` take precedence over `preset`
 * - Only `from`: from → from + 48 h
 * - Only `to`: now → to
 * - `preset`: now → now + preset length
 * - Nothing: now → now + 48 h
 *
 * Throws an INVALID_INPUT WeatherError if `to` is not after `from`.
 */
export function resolveTimeWindow(
  timeWindow: TimeWindow | undefined,
  now: Date = new Date()
): ResolvedTimeWindow {
  let from: Date;
  let to: Date;

  if (timeWindow?.from || timeWindow?.to) {
    from = timeWindow.from ? new Date(timeWindow.from) : now;
    to = timeWindow.to
      ? new Date(timeWindow.to)
      : addHours(from, DEFAULT_WINDOW_HOURS);
  } else {
    const hours = timeWindow?.preset
      ? PRESET_HOURS[timeWindow.preset]
      : DEFAULT_WINDOW_HOURS;
    from = now;
    to = addHours(now, hours);
  }

  if (to <= from) {
    throw createWeatherError(
      'INVALID_INPUT',
      `Invalid time window: "to" (${to.toISOString()}) must be after "from" (${from.toISOString()}).`,
      { from: from.toISOString(), to: to.toISOString() }
    );
  }

  return { from: from.toISOString(), to: to.toISOString() };
}

/** Whether a timestamp lies inside the window (both ends inclusive) */
export function isWithinTimeWindow(
  time: string | Date,
  window: ResolvedTimeWindow
): boolean {
  const t = new Date(time).getTime();
  return (
    t >= new Date(window.from).getTime() && t <= new Date(window.to).getTime()
  );
}

/**
 * Error for a window that contains no data, e.g. one entirely in the past
 * or beyond the forecast range. Includes the available range when known.
 */
export function createNoDataInWindowError(
  window: ResolvedTimeWindow,
  available?: { from: string; to: string }
): WeatherError {
  const range = available
    ? ` Data is available from ${available.from} to ${available.to}.`
    : '';
  return createWeatherError(
    'INVALID_INPUT',
    `No forecast data in the requested time window (${window.from} to ${window.to}).${range}`,
    { requestedWindow: window, availableRange: available }
  );
}
