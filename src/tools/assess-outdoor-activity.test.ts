/**
 * Unit tests for the outdoor activity assessment
 * Uses a stub proxy client routing forecast and MetAlerts requests.
 */

import { describe, it, expect } from 'vitest';
import {
  handleAssessOutdoorActivity,
  AssessOutdoorActivityInputSchema,
  type ComfortSlot,
} from './assess-outdoor-activity.js';
import type { ProxyClient } from '../domain/proxy-client.js';

function forecastHour(hour: number, thunder: number) {
  return {
    time: `2027-06-01T${String(hour).padStart(2, '0')}:00:00Z`,
    data: {
      instant: {
        details: { air_temperature: 15, wind_speed: 3, cloud_area_fraction: 40 },
      },
      next_1_hours: {
        summary: { symbol_code: 'partlycloudy_day' },
        details: {
          precipitation_amount: 0,
          probability_of_precipitation: thunder > 0 ? 60 : 5,
          probability_of_thunder: thunder,
        },
      },
    },
  };
}

const forecastResponse = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [9.61, 59.21, 23] },
  properties: {
    meta: { updated_at: '2027-06-01T06:00:00Z', units: {} },
    timeseries: [forecastHour(10, 0), forecastHour(11, 40), forecastHour(12, 0)],
  },
};

const alertsResponse = {
  features: [
    {
      when: { interval: ['2027-06-01T09:00:00+00:00', '2027-06-01T18:00:00+00:00'] },
      properties: {
        id: 't',
        event: 'thunderstorm',
        eventAwarenessName: 'Thunderstorm',
        title: 'Thunderstorm',
        area: 'Telemark',
        awareness_level: '2; yellow; Moderate',
        severity: 'Moderate',
        certainty: 'Likely',
        geographicDomain: 'land',
        description: 'Local thunderstorms',
      },
    },
  ],
};

const stubProxyClient = {
  fetch: async (path: string) => ({
    data: path.includes('/metalerts/') ? alertsResponse : forecastResponse,
    status: 200,
    headers: new Headers(),
    cache: { cached: false },
  }),
} as unknown as ProxyClient;

async function run() {
  const input = AssessOutdoorActivityInputSchema.parse({
    location: { lat: 59.21, lon: 9.61 },
    activity: 'hiking',
    timeWindow: { from: '2027-06-01T10:00:00Z', to: '2027-06-01T12:00:00Z' },
  });
  const result = await handleAssessOutdoorActivity(input, stubProxyClient);
  expect(result.isError).toBeFalsy();
  return result.structuredContent as {
    slots: ComfortSlot[];
    alerts?: Array<{ event_name: string }>;
    summary: string;
  };
}

describe('handleAssessOutdoorActivity', () => {
  it('rates an hour with thunder risk as poor and says why', async () => {
    const { slots } = await run();
    expect(slots.map((s) => s.score)).toEqual(['good', 'poor', 'good']);
    expect(slots[1].reason).toContain('thunder risk (40%)');
  });

  it('includes precipitation and thunder probability per hour', async () => {
    const { slots } = await run();
    expect(slots[1]).toMatchObject({
      probability_of_precipitation: 60,
      probability_of_thunder: 40,
      probability_unit: '%',
    });
  });

  it('includes MET warnings for the period', async () => {
    const { alerts, summary } = await run();
    expect(alerts?.map((a) => a.event_name)).toEqual(['Thunderstorm']);
    expect(summary).toContain('Warning: Thunderstorm (yellow)');
  });
});
