/**
 * Unit tests for the air quality tool's time handling
 * Uses a stub proxy client with a MET-shaped response.
 */

import { describe, it, expect } from 'vitest';
import { handleAirQuality, AirQualityInputSchema } from './air-quality.js';
import type { ProxyClient } from '../domain/proxy-client.js';

function hourlyEntry(time: string, aqi: number) {
  return {
    from: time,
    to: time,
    variables: { AQI: { value: aqi, units: '1' } },
  };
}

// Three hourly entries plus MET's daily summary entry (from !== to)
const metResponse = {
  data: {
    time: [
      hourlyEntry('2027-01-01T09:00:00Z', 1.2),
      hourlyEntry('2027-01-01T10:00:00Z', 1.4),
      hourlyEntry('2027-01-01T11:00:00Z', 1.3),
      {
        from: '2026-12-31T23:00:00Z',
        to: '2027-01-01T22:00:00Z',
        variables: { AQI: { value: 1.4, units: '1' } },
      },
    ],
  },
};

const stubProxyClient = {
  fetch: async () => ({
    data: metResponse,
    status: 200,
    headers: new Headers(),
    cache: { cached: false },
  }),
} as unknown as ProxyClient;

const oslo = { lat: 59.91, lon: 10.75 };

async function run(timeWindow: Record<string, string>) {
  const input = AirQualityInputSchema.parse({ location: oslo, timeWindow });
  return handleAirQuality(input, stubProxyClient);
}

describe('handleAirQuality time window', () => {
  it('returns only hourly entries inside the window, with timestamps', async () => {
    const result = await run({
      from: '2027-01-01T10:00:00Z',
      to: '2027-01-01T12:00:00Z',
    });

    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as {
      timeWindow: { from: string; to: string };
      hours: { time: string }[];
    };
    expect(output.hours.map((h) => h.time)).toEqual([
      '2027-01-01T10:00:00Z',
      '2027-01-01T11:00:00Z',
    ]);
    expect(output.timeWindow).toEqual({
      from: '2027-01-01T10:00:00.000Z',
      to: '2027-01-01T12:00:00.000Z',
    });
  });

  it('never returns the daily summary entry', async () => {
    const result = await run({
      from: '2026-12-31T00:00:00Z',
      to: '2027-01-02T00:00:00Z',
    });
    const output = result.structuredContent as { hours: { time: string }[] };
    expect(output.hours).toHaveLength(3);
  });

  it('returns INVALID_INPUT with the available range when no hours match', async () => {
    const result = await run({
      from: '2027-01-05T00:00:00Z',
      to: '2027-01-06T00:00:00Z',
    });
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { code: string; message: string };
    };
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.message).toContain('2027-01-01T09:00:00Z');
    expect(error.message).toContain('2027-01-01T11:00:00Z');
  });

  it('returns INVALID_INPUT when "to" is before "from"', async () => {
    const result = await run({
      from: '2027-01-01T12:00:00Z',
      to: '2027-01-01T09:00:00Z',
    });
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as { error: { code: string } };
    expect(error.code).toBe('INVALID_INPUT');
  });
});
