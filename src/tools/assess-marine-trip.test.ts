/**
 * Unit tests for marine trip assessment: official warnings
 * Uses a stub proxy client routing Oceanforecast and MetAlerts requests.
 */

import { describe, it, expect } from 'vitest';
import {
  handleAssessMarineTrip,
  applyWarningsToRisk,
  AssessMarineTripInputSchema,
} from './assess-marine-trip.js';
import type { AssessmentAlert } from './alerts.js';
import type { ProxyClient } from '../domain/proxy-client.js';

// Calm sea in the Oslo Fjord
const oceanResponse = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [10.6, 59.85, 0] },
  properties: {
    meta: { updated_at: '2027-01-05T06:00:00Z', units: {} },
    timeseries: [9, 10, 11, 12].map((h) => ({
      time: `2027-01-05T${String(h).padStart(2, '0')}:00:00Z`,
      data: {
        instant: {
          details: {
            sea_surface_wave_height: 0.2,
            sea_surface_wave_from_direction: 200,
            sea_water_temperature: 4,
            sea_water_speed: 0.1,
            sea_water_to_direction: 90,
          },
        },
      },
    })),
  },
};

function galeWarning(level: string) {
  return {
    features: [
      {
        when: { interval: ['2027-01-05T06:00:00+00:00', '2027-01-05T18:00:00+00:00'] },
        properties: {
          id: 'g',
          event: 'gale',
          eventAwarenessName: 'Gale',
          title: 'Gale',
          area: 'Skagerrak',
          awareness_level: level,
          severity: 'Severe',
          certainty: 'Likely',
          geographicDomain: 'marine',
          description: 'Strong gale',
        },
      },
    ],
  };
}

function stubProxy(alerts: unknown) {
  const paths: string[] = [];
  const client = {
    fetch: async (path: string) => {
      paths.push(path);
      return {
        data: path.includes('/metalerts/') ? alerts : oceanResponse,
        status: 200,
        headers: new Headers(),
        cache: { cached: false },
      };
    },
  } as unknown as ProxyClient;
  return { client, paths };
}

async function run(alerts: unknown) {
  const proxy = stubProxy(alerts);
  const input = AssessMarineTripInputSchema.parse({
    route: [
      { lat: 59.85, lon: 10.6 },
      { lat: 59.8, lon: 10.65 },
    ],
    vesselType: 'kayak',
    timeWindow: { from: '2027-01-05T09:00:00Z', to: '2027-01-05T12:00:00Z' },
  });
  const result = await handleAssessMarineTrip(input, proxy.client);
  expect(result.isError).toBeFalsy();
  return {
    paths: proxy.paths,
    output: result.structuredContent as {
      overall_risk: string;
      alerts?: Array<{ event_name: string; awareness_level: string }>;
      recommendation: string;
      summary: string;
    },
  };
}

describe('handleAssessMarineTrip warnings', () => {
  it('is safe in calm conditions without warnings', async () => {
    const { output } = await run({ features: [] });
    expect(output.overall_risk).toBe('safe');
    expect(output.alerts).toEqual([]);
  });

  it('raises the risk and recommends postponing for an orange gale warning', async () => {
    const { output, paths } = await run(galeWarning('3; orange; Severe'));
    expect(output.overall_risk).toBe('caution');
    // Same warning at start and end is listed once
    expect(output.alerts).toEqual([
      expect.objectContaining({ event_name: 'Gale', awareness_level: 'orange' }),
    ]);
    expect(output.recommendation).toMatch(/^Official MET warning in effect: Gale \(orange\)/);
    expect(output.summary).toContain('Warning: Gale (orange)');
    expect(paths.filter((p) => p.includes('/metalerts/'))).toHaveLength(2);
  });

  it('mentions a yellow warning without raising the risk', async () => {
    const { output } = await run(galeWarning('2; yellow; Moderate'));
    expect(output.overall_risk).toBe('safe');
    expect(output.recommendation).toMatch(/^Yellow MET warning in effect/);
  });
});

describe('applyWarningsToRisk', () => {
  const alert = (level: AssessmentAlert['awareness_level']): AssessmentAlert => ({
    event_name: 'Gale',
    awareness_level: level,
    area: 'Skagerrak',
    valid_from: '2027-01-05T06:00:00+00:00',
    valid_to: '2027-01-05T18:00:00+00:00',
  });

  it.each([
    ['safe', [], 'safe'],
    ['safe', ['yellow'], 'safe'],
    ['safe', ['orange'], 'caution'],
    ['safe', ['red'], 'dangerous'],
    ['extreme', ['orange'], 'extreme'],
  ] as const)('%s with %j warnings becomes %s', (risk, levels, expected) => {
    expect(applyWarningsToRisk(risk, levels.map(alert))).toBe(expected);
  });
});
