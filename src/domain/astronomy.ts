/**
 * Astronomy calculations for stargazing assessments.
 *
 * Sun position uses NOAA's solar position algorithm (accurate to about
 * 0.1° / 1 minute for sunrise and sunset at mid and high latitudes).
 * MET's Sunrise 3.0 API has no twilight times, so darkness is computed here.
 * Moon rise, set and phase come from MET (see the stargazing tool).
 */

const DEG = Math.PI / 180;
const MINUTE_MS = 60 * 1000;

/** Sun altitudes (degrees, disc centre) that define darkness levels */
export const SUN_ALTITUDE = {
  /** Sunrise/sunset: upper limb on the horizon, with refraction */
  horizon: -0.833,
  civil: -6,
  nautical: -12,
  astronomical: -18,
} as const;

export type DarknessLevel =
  | 'daylight'
  | 'civil_twilight'
  | 'nautical_twilight'
  | 'astronomical_twilight'
  | 'astronomical_night';

/**
 * Geometric elevation of the sun's centre above the horizon, in degrees
 * (no refraction). Longitude is east-positive.
 */
export function sunElevation(time: Date, lat: number, lon: number): number {
  const julianDay = time.getTime() / 86400000 + 2440587.5;
  const t = (julianDay - 2451545) / 36525; // Julian centuries since J2000

  const meanLong = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360;
  const meanAnomaly = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const eccentricity = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);

  const m = meanAnomaly * DEG;
  const equationOfCentre =
    Math.sin(m) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * m) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * m) * 0.000289;

  const omega = (125.04 - 1934.136 * t) * DEG;
  const apparentLong =
    (meanLong + equationOfCentre - 0.00569 - 0.00478 * Math.sin(omega)) * DEG;

  const meanObliquity =
    23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const obliquity = (meanObliquity + 0.00256 * Math.cos(omega)) * DEG;

  const declination = Math.asin(Math.sin(obliquity) * Math.sin(apparentLong));

  // Equation of time, in minutes
  const y = Math.tan(obliquity / 2) ** 2;
  const l0 = meanLong * DEG;
  const equationOfTime =
    (4 / DEG) *
    (y * Math.sin(2 * l0) -
      2 * eccentricity * Math.sin(m) +
      4 * eccentricity * y * Math.sin(m) * Math.cos(2 * l0) -
      0.5 * y * y * Math.sin(4 * l0) -
      1.25 * eccentricity * eccentricity * Math.sin(2 * m));

  const utcMinutes =
    time.getUTCHours() * 60 +
    time.getUTCMinutes() +
    time.getUTCSeconds() / 60 +
    time.getUTCMilliseconds() / 60000;
  const trueSolarMinutes = utcMinutes + equationOfTime + 4 * lon;
  const hourAngle = (trueSolarMinutes / 4 - 180) * DEG;

  const latRad = lat * DEG;
  const cosZenith =
    Math.sin(latRad) * Math.sin(declination) +
    Math.cos(latRad) * Math.cos(declination) * Math.cos(hourAngle);
  const zenith = Math.acos(Math.min(1, Math.max(-1, cosZenith)));

  return 90 - zenith / DEG;
}

/** Darkness level for a given sun elevation */
export function darknessLevel(sunElevationDeg: number): DarknessLevel {
  if (sunElevationDeg > SUN_ALTITUDE.horizon) return 'daylight';
  if (sunElevationDeg > SUN_ALTITUDE.civil) return 'civil_twilight';
  if (sunElevationDeg > SUN_ALTITUDE.nautical) return 'nautical_twilight';
  if (sunElevationDeg > SUN_ALTITUDE.astronomical) return 'astronomical_twilight';
  return 'astronomical_night';
}

export interface SunCrossing {
  time: Date;
  direction: 'rising' | 'setting';
}

/**
 * Times between start and end when the sun crosses the given altitude,
 * e.g. SUN_ALTITUDE.horizon for sunrise/sunset. Scans in 10-minute steps
 * and refines each crossing to within a few seconds.
 */
export function findSunCrossings(
  start: Date,
  end: Date,
  lat: number,
  lon: number,
  altitude: number
): SunCrossing[] {
  const step = 10 * MINUTE_MS;
  const above = (ms: number) => sunElevation(new Date(ms), lat, lon) > altitude;
  const crossings: SunCrossing[] = [];

  let prevMs = start.getTime();
  let prevAbove = above(prevMs);

  for (let ms = prevMs + step; ms <= end.getTime(); ms += step) {
    const nowAbove = above(ms);
    if (nowAbove !== prevAbove) {
      // Bisect between prevMs and ms
      let lo = prevMs;
      let hi = ms;
      while (hi - lo > 5000) {
        const mid = (lo + hi) / 2;
        if (above(mid) === prevAbove) lo = mid;
        else hi = mid;
      }
      crossings.push({
        time: new Date(Math.round((lo + hi) / 2)),
        direction: nowAbove ? 'rising' : 'setting',
      });
    }
    prevMs = ms;
    prevAbove = nowAbove;
  }

  return crossings;
}

/**
 * Approximate time of local solar noon on a UTC date (ignores the equation
 * of time, which is at most about 16 minutes). Used to split nights.
 */
export function approxSolarNoon(utcDate: string, lon: number): Date {
  const midnight = new Date(`${utcDate}T00:00:00Z`).getTime();
  return new Date(midnight + (12 - lon / 15) * 60 * MINUTE_MS);
}

/**
 * Fraction of the moon's disc that is lit (0-1), from MET's moon phase
 * angle (0 = new, 90 = first quarter, 180 = full, 270 = last quarter).
 */
export function moonIllumination(phaseDegrees: number): number {
  return (1 - Math.cos(phaseDegrees * DEG)) / 2;
}

export type MoonPhaseName =
  | 'new_moon'
  | 'waxing_crescent'
  | 'first_quarter'
  | 'waxing_gibbous'
  | 'full_moon'
  | 'waning_gibbous'
  | 'last_quarter'
  | 'waning_crescent';

const PHASE_NAMES: MoonPhaseName[] = [
  'new_moon',
  'waxing_crescent',
  'first_quarter',
  'waxing_gibbous',
  'full_moon',
  'waning_gibbous',
  'last_quarter',
  'waning_crescent',
];

/** Phase name from MET's phase angle; each name covers 45° */
export function moonPhaseName(phaseDegrees: number): MoonPhaseName {
  const normalized = ((phaseDegrees % 360) + 360) % 360;
  return PHASE_NAMES[Math.floor((normalized + 22.5) / 45) % 8];
}

export type DarknessKind = 'astronomical' | 'nautical' | 'civil' | 'none';

export interface DarkWindow {
  from: Date;
  to: Date;
  /** Darkest level reached: astronomical (sun below -18°) down to none (white night) */
  darkness: DarknessKind;
}

const DARKNESS_LEVELS: Array<{ kind: Exclude<DarknessKind, 'none'>; altitude: number }> = [
  { kind: 'astronomical', altitude: SUN_ALTITUDE.astronomical },
  { kind: 'nautical', altitude: SUN_ALTITUDE.nautical },
  { kind: 'civil', altitude: SUN_ALTITUDE.civil },
];

/**
 * The next dark period from a time (or the current one, if it is dark now),
 * as dark as it gets: astronomical darkness if the sun goes below -18°,
 * otherwise nautical or civil darkness. On white nights and under the
 * midnight sun (Nordic summer) the sun never gets below -6°: then the two
 * hours either side of solar midnight are returned, with darkness "none".
 */
export function findDarkWindow(lat: number, lon: number, from: Date, hoursAhead = 36): DarkWindow {
  const step = 5 * MINUTE_MS;
  const end = from.getTime() + hoursAhead * 60 * MINUTE_MS;

  for (const { kind, altitude } of DARKNESS_LEVELS) {
    let start: number | null = null;
    for (let t = from.getTime(); t <= end; t += step) {
      const dark = sunElevation(new Date(t), lat, lon) < altitude;
      if (dark && start === null) start = t;
      if (!dark && start !== null) {
        return { from: new Date(start), to: new Date(t), darkness: kind };
      }
    }
    if (start !== null) return { from: new Date(start), to: new Date(end), darkness: kind };
  }

  // White night or midnight sun: around the sun's lowest point
  let lowest = from.getTime();
  for (let t = from.getTime(); t <= from.getTime() + 24 * 60 * MINUTE_MS; t += step) {
    if (sunElevation(new Date(t), lat, lon) < sunElevation(new Date(lowest), lat, lon)) lowest = t;
  }
  return {
    from: new Date(lowest - 2 * 60 * MINUTE_MS),
    to: new Date(lowest + 2 * 60 * MINUTE_MS),
    darkness: 'none',
  };
}
