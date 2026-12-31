/**
 * Moon data from MET Sunrise 3.0 (moonrise, moonset, phase), shared by
 * the stargazing and sun/moon tools.
 */

import type { ProxyClient } from './proxy-client.js';
import type { CacheMetadata } from './types.js';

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
  /** UTC date (YYYY-MM-DD) */
  date: string;
  rise: Date | null;
  set: Date | null;
  /** True if the moon is above the horizon even at its lowest that day */
  upAllDay: boolean;
  /** MET phase angle: 0 = new, 90 = first quarter, 180 = full, 270 = last quarter */
  phase: number;
}

/**
 * The proxy allows 5 requests/s with a burst of 10. After the first few
 * calls, space them out so long date ranges don't get rate-limited.
 */
const UNPACED_CALLS = 8;
const PACING_MS = 250;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch MET moon data for each UTC date, sequentially. The returned cache
 * metadata says cached only if every response came from the proxy cache,
 * with the oldest age.
 */
export async function fetchMoonDays(
  dates: string[],
  lat: number,
  lon: number,
  proxyClient: ProxyClient
): Promise<{ days: MoonDay[]; cache: CacheMetadata }> {
  const days: MoonDay[] = [];
  let allCached = dates.length > 0;
  let maxAge: number | undefined;

  for (const [index, date] of dates.entries()) {
    if (index >= UNPACED_CALLS) await sleep(PACING_MS);

    const params = new URLSearchParams({
      lat: lat.toString(),
      lon: lon.toString(),
      date,
      offset: '+00:00',
    });
    const response = await proxyClient.fetch<MetMoonResponse>(
      `/weatherapi/sunrise/3.0/moon?${params.toString()}`
    );
    allCached &&= response.cache.cached;
    if (response.cache.ageSeconds !== undefined) {
      maxAge = Math.max(maxAge ?? 0, response.cache.ageSeconds);
    }
    const p = response.data.properties;
    days.push({
      date,
      rise: p.moonrise.time ? new Date(p.moonrise.time) : null,
      set: p.moonset.time ? new Date(p.moonset.time) : null,
      upAllDay: p.low_moon.visible,
      phase: p.moonphase,
    });
  }

  return { days, cache: { cached: allCached, ageSeconds: allCached ? maxAge : undefined } };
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

  const date = time.toISOString().slice(0, 10);
  const day = days.find((d) => d.date === date) ?? days[0];
  return day ? day.upAllDay : false;
}
