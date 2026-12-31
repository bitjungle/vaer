/**
 * Unit tests for the weather alerts tool (MetAlerts 2.0)
 * Uses a stub proxy client with MET-shaped responses.
 */

import { describe, it, expect } from 'vitest';
import {
  handleGetAlerts,
  fetchAlerts,
  fetchAlertsForAssessment,
  parseAwarenessLevel,
  metAlertsLanguage,
  AlertsInputSchema,
  type WeatherAlert,
} from './alerts.js';
import { isMetAlertsArea } from '../domain/coverage-validator.js';
import type { ProxyClient } from '../domain/proxy-client.js';

function feature(id: string, level: string, from: string, to: string, event = 'snow') {
  return {
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [] },
    when: { interval: [from, to] },
    properties: {
      id,
      event,
      eventAwarenessName: event === 'gale' ? 'Gale' : 'Snow',
      title: `${event} warning ${id}`,
      area: 'Telemark',
      awareness_level: level,
      severity: 'Moderate',
      certainty: 'Likely',
      geographicDomain: event === 'gale' ? 'marine' : 'land',
      description: 'Description',
      instruction: 'Instruction',
      consequences: 'Consequences',
      triggerLevel: '10cm/24h',
      web: 'https://www.met.no/',
    },
  };
}

const metResponse = {
  type: 'FeatureCollection',
  lang: 'en',
  lastChange: '2026-12-31T20:00:00+00:00',
  features: [
    feature('a', '2; yellow; Moderate', '2027-01-02T00:00:00+00:00', '2027-01-02T12:00:00+00:00'),
    feature('b', '3; orange; Severe', '2027-01-01T06:00:00+00:00', '2027-01-01T18:00:00+00:00', 'gale'),
    feature('c', '2; yellow; Moderate', '2026-12-31T09:00:00+00:00', '2027-01-01T08:00:00+00:00'),
  ],
};

function stubProxy(response: unknown = metResponse, fail = false) {
  const paths: string[] = [];
  const client = {
    fetch: async (path: string) => {
      paths.push(path);
      if (fail) throw { code: 'MET_API_UNAVAILABLE', message: 'down', retryable: true };
      return { data: response, status: 200, headers: new Headers(), cache: { cached: true, ageSeconds: 30 } };
    },
  } as unknown as ProxyClient;
  return { client, paths };
}

const SKIEN = { lat: 59.21, lon: 9.61 };

describe('helpers', () => {
  it.each([
    ['2; yellow; Moderate', 'yellow'],
    ['3; orange; Severe', 'orange'],
    ['4; red; Extreme', 'red'],
    ['unexpected', 'yellow'],
  ])('parses awareness level %s as %s', (value, level) => {
    expect(parseAwarenessLevel(value)).toBe(level);
  });

  it.each([
    ['en', 'en'],
    ['no', 'no'],
    ['nb', 'no'],
    ['nn-NO', 'no'],
    ['sv', 'en'],
  ])('maps language %s to MET lang=%s', (language, lang) => {
    expect(metAlertsLanguage(language)).toBe(lang);
  });

  it('covers Norway, sea areas and Svalbard but not Paris', () => {
    expect(isMetAlertsArea(59.21, 9.61)).toBe(true);
    expect(isMetAlertsArea(78.22, 15.65)).toBe(true);
    expect(isMetAlertsArea(64.0, 2.0)).toBe(true);
    expect(isMetAlertsArea(48.85, 2.35)).toBe(false);
  });
});

describe('fetchAlerts', () => {
  it('requests current.json for the position and language', async () => {
    const { client, paths } = stubProxy();
    await fetchAlerts(SKIEN, 'nb', client);
    expect(paths[0]).toBe('/weatherapi/metalerts/2.0/current.json?lat=59.21&lon=9.61&lang=no');
  });

  it('normalizes warnings, most serious first, then by start time', async () => {
    const { client } = stubProxy();
    const { alerts } = await fetchAlerts(SKIEN, 'en', client);
    expect(alerts.map((a) => a.id)).toEqual(['b', 'c', 'a']);
    expect(alerts[0]).toMatchObject<Partial<WeatherAlert>>({
      event: 'gale',
      event_name: 'Gale',
      awareness_level: 'orange',
      geographic_domain: 'marine',
      valid_from: '2027-01-01T06:00:00+00:00',
      valid_to: '2027-01-01T18:00:00+00:00',
      instruction: 'Instruction',
    });
  });

  it('keeps only warnings that overlap a window', async () => {
    const { client } = stubProxy();
    const { alerts } = await fetchAlerts(SKIEN, 'en', client, {
      from: '2027-01-01T20:00:00.000Z',
      to: '2027-01-02T06:00:00.000Z',
    });
    expect(alerts.map((a) => a.id)).toEqual(['a']);
  });
});

describe('handleGetAlerts', () => {
  async function run(args: Record<string, unknown>, proxy = stubProxy()) {
    const input = AlertsInputSchema.parse({ location: SKIEN, ...args });
    return handleGetAlerts(input, proxy.client);
  }

  it('returns warnings with MET attribution and cache metadata', async () => {
    const result = await run({});
    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as {
      source: { provider: string; product: string; cached: boolean };
      alerts: WeatherAlert[];
      lastChange: string;
    };
    expect(output.source).toMatchObject({ provider: 'MET Norway', product: 'MetAlerts 2.0', cached: true });
    expect(output.alerts).toHaveLength(3);
    expect(output.lastChange).toBe('2026-12-31T20:00:00+00:00');
  });

  it('says so when there are no warnings', async () => {
    const result = await run({}, stubProxy({ features: [] }));
    expect((result.content[0] as { text: string }).text).toContain('No MET weather warnings');
  });

  it('rejects locations outside the MetAlerts area without calling MET', async () => {
    const proxy = stubProxy();
    const input = AlertsInputSchema.parse({ location: { lat: 48.85, lon: 2.35 } });
    const result = await handleGetAlerts(input, proxy.client);
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: string } }).error.code).toBe('OUT_OF_COVERAGE');
    expect(proxy.paths).toHaveLength(0);
  });

  it('passes upstream errors through', async () => {
    const result = await run({}, stubProxy(undefined, true));
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: string } }).error.code).toBe('MET_API_UNAVAILABLE');
  });
});

describe('fetchAlertsForAssessment', () => {
  const window = { from: '2027-01-01T00:00:00.000Z', to: '2027-01-01T23:00:00.000Z' };

  it('returns compact warnings and summary lines', async () => {
    const result = await fetchAlertsForAssessment(SKIEN, 'en', stubProxy().client, window);
    expect(result.alerts?.map((a) => a.event_name)).toEqual(['Gale', 'Snow']);
    expect(result.alerts?.[0]).not.toHaveProperty('description');
    expect(result.summaryLines[0]).toMatch(/^Warning: Gale \(orange\)/);
  });

  it('returns nothing outside the MetAlerts area', async () => {
    const proxy = stubProxy();
    const result = await fetchAlertsForAssessment({ lat: 48.85, lon: 2.35 }, 'en', proxy.client, window);
    expect(result).toEqual({ summaryLines: [] });
    expect(proxy.paths).toHaveLength(0);
  });

  it('returns a note instead of failing when MET is unavailable', async () => {
    const result = await fetchAlertsForAssessment(SKIEN, 'en', stubProxy(undefined, true).client, window);
    expect(result.alerts).toBeUndefined();
    expect(result.note).toContain('could not be fetched');
  });
});
