/**
 * Unit tests for astronomy calculations.
 * Reference values are from MET's Sunrise 3.0 API for Skien (59.21 N, 9.61 E).
 */

import { describe, it, expect } from 'vitest';
import {
  sunElevation,
  darknessLevel,
  findSunCrossings,
  approxSolarNoon,
  moonIllumination,
  moonPhaseName,
  SUN_ALTITUDE,
  findDarkWindow,
} from './astronomy.js';

const SKIEN = { lat: 59.21, lon: 9.61 };

function minutesApart(a: Date, b: Date): number {
  return Math.abs(a.getTime() - b.getTime()) / 60000;
}

describe('sunElevation', () => {
  it.each([
    ['solar noon, 1 Jan 2027', '2027-01-01T11:24:00Z', 7.79],
    ['solar midnight, 1 Jan 2027', '2026-12-31T23:24:00Z', -53.83],
    ['solar midnight, midsummer 2027', '2027-06-20T23:23:00Z', -7.36],
  ])('matches MET at %s', (_label, time, metElevation) => {
    expect(sunElevation(new Date(time), SKIEN.lat, SKIEN.lon)).toBeCloseTo(metElevation, 1);
  });
});

describe('findSunCrossings', () => {
  it('finds sunrise and sunset within a minute of MET (08:16 and 14:33 UTC)', () => {
    const crossings = findSunCrossings(
      new Date('2027-01-01T00:00:00Z'),
      new Date('2027-01-02T00:00:00Z'),
      SKIEN.lat,
      SKIEN.lon,
      SUN_ALTITUDE.horizon
    );
    expect(crossings.map((c) => c.direction)).toEqual(['rising', 'setting']);
    // MET gives whole minutes; compare with the middle of that minute
    expect(minutesApart(crossings[0].time, new Date('2027-01-01T08:16:30Z'))).toBeLessThan(1);
    expect(minutesApart(crossings[1].time, new Date('2027-01-01T14:33:30Z'))).toBeLessThan(1);
  });

  it('finds no astronomical darkness at midsummer in Skien', () => {
    const crossings = findSunCrossings(
      new Date('2027-06-20T12:00:00Z'),
      new Date('2027-06-21T12:00:00Z'),
      SKIEN.lat,
      SKIEN.lon,
      SUN_ALTITUDE.astronomical
    );
    expect(crossings).toEqual([]);
  });
});

describe('darknessLevel', () => {
  it.each([
    [10, 'daylight'],
    [-0.5, 'daylight'],
    [-3, 'civil_twilight'],
    [-9, 'nautical_twilight'],
    [-15, 'astronomical_twilight'],
    [-18, 'astronomical_night'],
    [-40, 'astronomical_night'],
  ])('sun at %d° is %s', (elevation, level) => {
    expect(darknessLevel(elevation)).toBe(level);
  });
});

describe('approxSolarNoon', () => {
  it('is about 11:22 UTC in Skien', () => {
    expect(approxSolarNoon('2027-01-01', SKIEN.lon).toISOString()).toBe(
      '2027-01-01T11:21:33.600Z'
    );
  });
});

describe('moon helpers', () => {
  it.each([
    [0, 0],
    [90, 0.5],
    [180, 1],
    [270, 0.5],
  ])('phase %d° is %d lit', (phase, illumination) => {
    expect(moonIllumination(phase)).toBeCloseTo(illumination, 5);
  });

  it.each([
    [0, 'new_moon'],
    [350, 'new_moon'],
    [45, 'waxing_crescent'],
    [90, 'first_quarter'],
    [135, 'waxing_gibbous'],
    [180, 'full_moon'],
    [225, 'waning_gibbous'],
    [284, 'last_quarter'],
    [315, 'waning_crescent'],
  ])('phase %d° is %s', (phase, name) => {
    expect(moonPhaseName(phase)).toBe(name);
  });
});

describe('findDarkWindow', () => {
  it('finds astronomical darkness on a January evening in Skien', () => {
    const window = findDarkWindow(SKIEN.lat, SKIEN.lon, new Date('2027-01-06T12:00:00Z'));
    expect(window.darkness).toBe('astronomical');
    expect(minutesApart(window.from, new Date('2027-01-06T17:18:00Z'))).toBeLessThan(6);
    expect(minutesApart(window.to, new Date('2027-01-07T05:36:00Z'))).toBeLessThan(6);
  });

  it('starts now when it is already dark', () => {
    const now = new Date('2027-01-06T22:00:00Z');
    expect(findDarkWindow(SKIEN.lat, SKIEN.lon, now).from).toEqual(now);
  });

  it('falls back to civil darkness on a June night in Skien', () => {
    // Sun reaches about -7.4° at midsummer: no nautical or astronomical darkness
    expect(findDarkWindow(SKIEN.lat, SKIEN.lon, new Date('2027-06-20T12:00:00Z')).darkness).toBe('civil');
  });

  it('returns the hours around solar midnight under the midnight sun', () => {
    const window = findDarkWindow(69.65, 18.96, new Date('2027-06-20T12:00:00Z'));
    expect(window.darkness).toBe('none');
    expect((window.to.getTime() - window.from.getTime()) / 3600000).toBe(4);
    // Solar midnight in Tromsø is about 22:45 UTC
    expect(window.from.getUTCHours()).toBeGreaterThanOrEqual(20);
  });
});
