/**
 * Weather Alerts Tool
 * Official MET Norway weather warnings (MetAlerts 2.0) for a location:
 * Norway, Norwegian sea areas and Svalbard.
 */

import { z } from 'zod';
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ProxyClient } from '../domain/proxy-client.js';
import { buildSourceMetadata } from '../domain/attribution.js';
import { buildToolResponse, buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError, createOutOfCoverageError, isWeatherError } from '../domain/error-handler.js';
import { isMetAlertsArea } from '../domain/coverage-validator.js';
import { logger } from '../domain/logger.js';
import type { CacheMetadata } from '../domain/types.js';
import {
  CoordinateSchema,
  TimeWindowSchema,
  LanguageSchema,
  SourceMetadataSchema,
  ResolvedTimeWindowSchema,
  type Coordinate,
} from '../domain/schemas/common.js';
import {
  resolveTimeWindow,
  type ResolvedTimeWindow,
} from '../domain/time-window.js';

export const AlertsInputSchema = z.object({
  location: CoordinateSchema,
  timeWindow: TimeWindowSchema.describe(
    'Optional: only warnings valid during this window. Default: all current and upcoming warnings.'
  ),
  language: LanguageSchema,
});

export type AlertsInput = z.infer<typeof AlertsInputSchema>;

export const AwarenessLevel = z.enum(['yellow', 'orange', 'red']);
export type AwarenessLevelType = z.infer<typeof AwarenessLevel>;

export const WeatherAlertSchema = z.object({
  id: z.string(),
  event: z.string().describe('MET event code, e.g. snow, gale, icing, rainFlood'),
  event_name: z.string(),
  title: z.string(),
  area: z.string(),
  awareness_level: AwarenessLevel,
  severity: z.string(),
  certainty: z.string(),
  geographic_domain: z.string().describe('land or marine'),
  valid_from: z.string(),
  valid_to: z.string(),
  description: z.string(),
  instruction: z.string().optional(),
  consequences: z.string().optional(),
  trigger_level: z.string().optional(),
  web: z.string().optional(),
});

export type WeatherAlert = z.infer<typeof WeatherAlertSchema>;

export const AlertsOutputSchema = z.object({
  source: SourceMetadataSchema,
  location: z.object({ lat: z.number(), lon: z.number() }),
  timeWindow: ResolvedTimeWindowSchema.optional(),
  lastChange: z.string().optional().describe('When MET last changed its warnings'),
  alerts: z.array(WeatherAlertSchema),
});

export type AlertsOutput = z.infer<typeof AlertsOutputSchema>;

/**
 * MET MetAlerts 2.0 response (current.json). Geometry is left out: the
 * polygons are large and not useful in text answers.
 */
interface MetAlertsResponse {
  lastChange?: string;
  features: Array<{
    when?: { interval?: [string, string] };
    properties: {
      id: string;
      event: string;
      eventAwarenessName?: string;
      title: string;
      area: string;
      awareness_level: string; // e.g. "2; yellow; Moderate"
      severity: string;
      certainty: string;
      geographicDomain: string;
      description: string;
      instruction?: string;
      consequences?: string;
      triggerLevel?: string;
      web?: string;
      eventEndingTime?: string;
    };
  }>;
}

const LEVEL_ORDER: AwarenessLevelType[] = ['red', 'orange', 'yellow'];

/** MET's awareness_level looks like "2; yellow; Moderate" */
export function parseAwarenessLevel(value: string): AwarenessLevelType {
  const colour = value.split(';')[1]?.trim().toLowerCase();
  return AwarenessLevel.safeParse(colour).success
    ? (colour as AwarenessLevelType)
    : 'yellow';
}

/** MET publishes warnings in Norwegian ("no") and English ("en") */
export function metAlertsLanguage(language: string): 'no' | 'en' {
  return /^(no|nb|nn)\b/i.test(language) ? 'no' : 'en';
}

function overlaps(alert: WeatherAlert, window: ResolvedTimeWindow): boolean {
  return (
    new Date(alert.valid_from) <= new Date(window.to) &&
    new Date(alert.valid_to) >= new Date(window.from)
  );
}

/**
 * Fetch and normalize warnings for a location, most serious first.
 * Optionally keeps only warnings that overlap a time window.
 * Reused by the assessment tools.
 */
export async function fetchAlerts(
  location: Coordinate,
  language: string,
  proxyClient: ProxyClient,
  window?: ResolvedTimeWindow
): Promise<{ alerts: WeatherAlert[]; lastChange?: string; cache: CacheMetadata }> {
  const params = new URLSearchParams({
    lat: location.lat.toString(),
    lon: location.lon.toString(),
    lang: metAlertsLanguage(language),
  });
  const response = await proxyClient.fetch<MetAlertsResponse>(
    `/weatherapi/metalerts/2.0/current.json?${params.toString()}`
  );

  const alerts = response.data.features
    .map((feature): WeatherAlert => {
      const p = feature.properties;
      // MET always sends an interval; fall back to now and the event end
      const from = feature.when?.interval?.[0] ?? new Date().toISOString();
      const to = feature.when?.interval?.[1] ?? p.eventEndingTime ?? from;
      return {
        id: p.id,
        event: p.event,
        event_name: p.eventAwarenessName ?? p.event,
        title: p.title,
        area: p.area,
        awareness_level: parseAwarenessLevel(p.awareness_level),
        severity: p.severity,
        certainty: p.certainty,
        geographic_domain: p.geographicDomain,
        valid_from: from,
        valid_to: to,
        description: p.description,
        instruction: p.instruction,
        consequences: p.consequences,
        trigger_level: p.triggerLevel,
        web: p.web,
      };
    })
    .filter((alert) => !window || overlaps(alert, window))
    .sort(
      (a, b) =>
        LEVEL_ORDER.indexOf(a.awareness_level) - LEVEL_ORDER.indexOf(b.awareness_level) ||
        a.valid_from.localeCompare(b.valid_from)
    );

  return { alerts, lastChange: response.data.lastChange, cache: response.cache };
}

/** One line per warning, for summaries */
export function describeAlert(
  alert: Pick<WeatherAlert, 'event_name' | 'awareness_level' | 'valid_from' | 'valid_to' | 'area'>
): string {
  return `${alert.event_name} (${alert.awareness_level}) ${alert.valid_from} to ${alert.valid_to}: ${alert.area}`;
}

/**
 * Weather Alerts Tool Handler
 */
export async function handleGetAlerts(
  input: AlertsInput,
  proxyClient: ProxyClient
): Promise<CallToolResult> {
  try {
    if (!isMetAlertsArea(input.location.lat, input.location.lon)) {
      return buildErrorResponse(
        createOutOfCoverageError(
          'MET weather warnings cover Norway, Norwegian sea areas and Svalbard only.',
          input.location
        )
      );
    }

    const window = input.timeWindow ? resolveTimeWindow(input.timeWindow) : undefined;
    const { alerts, lastChange, cache } = await fetchAlerts(
      input.location,
      input.language,
      proxyClient,
      window
    );

    const output: AlertsOutput = {
      source: buildSourceMetadata('MetAlerts 2.0', cache),
      location: { lat: input.location.lat, lon: input.location.lon },
      timeWindow: window,
      lastChange,
      alerts,
    };

    const summary =
      alerts.length === 0
        ? `No MET weather warnings for ${input.location.lat.toFixed(2)}°N, ${input.location.lon.toFixed(2)}°E${window ? ' in this period' : ''}.`
        : [`${alerts.length} MET weather warning(s):`, ...alerts.map((a) => `- ${describeAlert(a)}`)].join('\n');

    logger.info('Weather alerts tool completed', {
      location: input.location,
      alerts: alerts.length,
    });

    return buildToolResponse(output, summary);
  } catch (error) {
    logger.error('Weather alerts tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });

    if (isWeatherError(error)) {
      return buildErrorResponse(error);
    }

    return buildErrorResponse(
      createWeatherError(
        'INTERNAL_ERROR',
        'An unexpected error occurred while fetching weather warnings.',
        { error: error instanceof Error ? error.message : String(error) }
      )
    );
  }
}

/** Compact warning for inclusion in assessment outputs */
export const AssessmentAlertSchema = WeatherAlertSchema.pick({
  event_name: true,
  awareness_level: true,
  area: true,
  valid_from: true,
  valid_to: true,
  web: true,
});

export type AssessmentAlert = z.infer<typeof AssessmentAlertSchema>;

/**
 * Warnings overlapping an assessment window, for the assessment tools.
 * Never throws: outside the MetAlerts area it returns no alerts, and if
 * MET can't be reached it returns a note instead, so the assessment
 * still works.
 */
export async function fetchAlertsForAssessment(
  location: Coordinate,
  language: string,
  proxyClient: ProxyClient,
  window: ResolvedTimeWindow
): Promise<{ alerts?: AssessmentAlert[]; note?: string; summaryLines: string[] }> {
  if (!isMetAlertsArea(location.lat, location.lon)) {
    return { summaryLines: [] };
  }

  try {
    const { alerts } = await fetchAlerts(location, language, proxyClient, window);
    return {
      alerts: alerts.map((a) => ({
        event_name: a.event_name,
        awareness_level: a.awareness_level,
        area: a.area,
        valid_from: a.valid_from,
        valid_to: a.valid_to,
        web: a.web,
      })),
      summaryLines: alerts.map((a) => `Warning: ${describeAlert(a)}`),
    };
  } catch (error) {
    logger.warn('Could not fetch weather warnings for assessment', {
      error: error instanceof Error ? error.message : String(error),
      location,
    });
    return {
      note: 'MET weather warnings could not be fetched; check met.no or weather_get_alerts.',
      summaryLines: [],
    };
  }
}
