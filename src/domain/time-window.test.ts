/**
 * Unit tests for time window resolution
 */

import { describe, it, expect } from 'vitest';
import {
  resolveTimeWindow,
  isWithinTimeWindow,
  createNoDataInWindowError,
  DEFAULT_WINDOW_HOURS,
} from './time-window.js';
import { TimeWindowSchema } from './schemas/common.js';

const NOW = new Date('2026-12-31T12:00:00Z');
const HOUR_MS = 60 * 60 * 1000;

function hoursBetween(window: { from: string; to: string }): number {
  return (new Date(window.to).getTime() - new Date(window.from).getTime()) / HOUR_MS;
}

describe('resolveTimeWindow', () => {
  it('defaults to the next 48 hours', () => {
    const window = resolveTimeWindow(undefined, NOW);
    expect(window.from).toBe(NOW.toISOString());
    expect(hoursBetween(window)).toBe(DEFAULT_WINDOW_HOURS);
  });

  it.each([
    ['next_24h', 24],
    ['next_48h', 48],
    ['next_7d', 168],
    ['full_available', 240],
  ] as const)('resolves preset %s to %i hours from now', (preset, hours) => {
    const window = resolveTimeWindow({ preset }, NOW);
    expect(window.from).toBe(NOW.toISOString());
    expect(hoursBetween(window)).toBe(hours);
  });

  it('uses an absolute from/to window', () => {
    const window = resolveTimeWindow(
      { from: '2027-01-01T09:00:00Z', to: '2027-01-01T12:00:00Z' },
      NOW
    );
    expect(window).toEqual({
      from: '2027-01-01T09:00:00.000Z',
      to: '2027-01-01T12:00:00.000Z',
    });
  });

  it('prefers from/to over a preset', () => {
    const window = resolveTimeWindow(
      { preset: 'next_7d', from: '2027-01-04T00:00:00Z', to: '2027-01-05T00:00:00Z' },
      NOW
    );
    expect(window.from).toBe('2027-01-04T00:00:00.000Z');
    expect(hoursBetween(window)).toBe(24);
  });

  it('fills a missing "to" with from + 48 hours', () => {
    const window = resolveTimeWindow({ from: '2027-01-02T06:00:00Z' }, NOW);
    expect(window).toEqual({
      from: '2027-01-02T06:00:00.000Z',
      to: '2027-01-04T06:00:00.000Z',
    });
  });

  it('fills a missing "from" with now', () => {
    const window = resolveTimeWindow({ to: '2027-01-01T00:00:00Z' }, NOW);
    expect(window).toEqual({
      from: NOW.toISOString(),
      to: '2027-01-01T00:00:00.000Z',
    });
  });

  it('converts UTC offsets to UTC', () => {
    const window = resolveTimeWindow(
      { from: '2027-01-01T10:00:00+01:00', to: '2027-01-01T13:00:00+01:00' },
      NOW
    );
    expect(window).toEqual({
      from: '2027-01-01T09:00:00.000Z',
      to: '2027-01-01T12:00:00.000Z',
    });
  });

  it('rejects "to" before "from" with INVALID_INPUT', () => {
    expect(() =>
      resolveTimeWindow(
        { from: '2027-01-01T12:00:00Z', to: '2027-01-01T09:00:00Z' },
        NOW
      )
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('rejects an empty window (to equal to from)', () => {
    expect(() =>
      resolveTimeWindow(
        { from: '2027-01-01T12:00:00Z', to: '2027-01-01T12:00:00Z' },
        NOW
      )
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('rejects only "to" in the past, since the window starts now', () => {
    expect(() =>
      resolveTimeWindow({ to: '2026-12-30T00:00:00Z' }, NOW)
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('accepts a window in the past; the tool decides whether data exists', () => {
    const window = resolveTimeWindow(
      { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' },
      NOW
    );
    expect(hoursBetween(window)).toBe(24);
  });
});

describe('isWithinTimeWindow', () => {
  const window = { from: '2027-01-01T09:00:00.000Z', to: '2027-01-01T12:00:00.000Z' };

  it('includes both ends', () => {
    expect(isWithinTimeWindow('2027-01-01T09:00:00Z', window)).toBe(true);
    expect(isWithinTimeWindow('2027-01-01T12:00:00Z', window)).toBe(true);
  });

  it('excludes times outside the window', () => {
    expect(isWithinTimeWindow('2027-01-01T08:59:59Z', window)).toBe(false);
    expect(isWithinTimeWindow('2027-01-01T12:00:01Z', window)).toBe(false);
  });
});

describe('createNoDataInWindowError', () => {
  it('returns INVALID_INPUT with the available range in the message', () => {
    const error = createNoDataInWindowError(
      { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' },
      { from: '2026-12-31T12:00:00Z', to: '2027-01-10T00:00:00Z' }
    );
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('2026-12-31T12:00:00Z');
    expect(error.message).toContain('2027-01-10T00:00:00Z');
  });
});

describe('TimeWindowSchema', () => {
  it('accepts Z and UTC offset timestamps', () => {
    expect(TimeWindowSchema.safeParse({ from: '2027-01-01T10:00:00Z' }).success).toBe(true);
    expect(TimeWindowSchema.safeParse({ from: '2027-01-01T10:00:00+01:00' }).success).toBe(true);
  });

  it('rejects timestamps without a timezone', () => {
    expect(TimeWindowSchema.safeParse({ from: '2027-01-01T10:00:00' }).success).toBe(false);
  });
});
