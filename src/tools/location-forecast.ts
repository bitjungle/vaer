/**
 * Location Forecast Tool
 * Provides hourly weather forecasts for any location on Earth using MET Norway's Locationforecast API
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ProxyClient } from '../domain/proxy-client.js';
import { buildSourceMetadata } from '../domain/attribution.js';
import { buildToolResponse, buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError } from '../domain/error-handler.js';
import { globalModelNote } from '../domain/coverage-validator.js';
import { logger } from '../domain/logger.js';
import {
  CoordinateSchema,
  TimeWindowSchema,
  LanguageSchema,
  type Coordinate,
} from '../domain/schemas/common.js';
import {
  resolveTimeWindow,
  isWithinTimeWindow,
  createNoDataInWindowError,
  type ResolvedTimeWindow,
} from '../domain/time-window.js';

/**
 * Tool input schema
 */
export const LocationForecastInputSchema = z.object({
  location: CoordinateSchema,
  timeWindow: TimeWindowSchema,
  resolution: z
    .enum(['hourly', '3-hourly'])
    .default('hourly')
    .describe('Time resolution for forecast data'),
  includeProbabilistic: z
    .boolean()
    .default(false)
    .describe(
      'Include probabilistic forecasts (10th and 90th percentiles)'
    ),
  language: LanguageSchema,
});

export type LocationForecastInput = z.infer<
  typeof LocationForecastInputSchema
>;

/**
 * Weather data point schema
 */
export const WeatherPointSchema = z.object({
  time: z.string().datetime(),
  air_temperature: z.number(),
  air_temperature_unit: z.literal('C'),
  wind_speed: z.number(),
  wind_speed_unit: z.literal('m/s'),
  wind_direction: z.number().optional(),
  wind_direction_unit: z.literal('degrees').optional(),
  precipitation_rate: z.number().optional(),
  precipitation_unit: z.literal('mm/h').optional(),
  precipitation_rate_min: z
    .number()
    .optional()
    .describe('Lower end of the likely precipitation (mm/h); hourly part only'),
  precipitation_rate_max: z
    .number()
    .optional()
    .describe('Upper end of the likely precipitation (mm/h); hourly part only'),
  probability_of_precipitation: z
    .number()
    .optional()
    .describe('Chance of precipitation in the next hour (%); hourly part only'),
  probability_of_precipitation_unit: z.literal('%').optional(),
  probability_of_thunder: z
    .number()
    .optional()
    .describe('Chance of thunder in the next hour (%); hourly part only'),
  probability_of_thunder_unit: z.literal('%').optional(),
  apparent_air_temperature: z
    .number()
    .optional()
    .describe('"Feels like" temperature, including wind chill'),
  apparent_air_temperature_unit: z.literal('C').optional(),
  air_pressure_at_sea_level: z.number().optional(),
  air_pressure_at_sea_level_unit: z.literal('hPa').optional(),
  ultraviolet_index_clear_sky: z
    .number()
    .optional()
    .describe('UV index assuming clear sky (dimensionless); hourly part only'),
  relative_humidity: z.number().optional(),
  relative_humidity_unit: z.literal('%').optional(),
  cloud_area_fraction: z.number().optional(),
  cloud_area_fraction_unit: z.literal('%').optional(),
  cloud_area_fraction_low: z
    .number()
    .optional()
    .describe('Low cloud cover (below about 2 km)'),
  cloud_area_fraction_low_unit: z.literal('%').optional(),
  cloud_area_fraction_medium: z
    .number()
    .optional()
    .describe('Medium cloud cover (about 2-6 km)'),
  cloud_area_fraction_medium_unit: z.literal('%').optional(),
  cloud_area_fraction_high: z
    .number()
    .optional()
    .describe('High cloud cover (above about 6 km), e.g. thin cirrus'),
  cloud_area_fraction_high_unit: z.literal('%').optional(),
  fog_area_fraction: z
    .number()
    .optional()
    .describe('Fog cover; only in the hourly part of the forecast'),
  fog_area_fraction_unit: z.literal('%').optional(),
  dew_point_temperature: z.number().optional(),
  dew_point_temperature_unit: z.literal('C').optional(),
  wind_speed_of_gust: z
    .number()
    .optional()
    .describe('Wind gusts; only in the hourly part of the forecast'),
  wind_speed_of_gust_unit: z.literal('m/s').optional(),
  symbol_code: z.string(),
  air_temperature_p10: z.number().optional(),
  air_temperature_p90: z.number().optional(),
});

export type WeatherPoint = z.infer<typeof WeatherPointSchema>;

/**
 * Tool output schema
 */
export const LocationForecastOutputSchema = z.object({
  source: z.object({
    provider: z.literal('MET Norway'),
    product: z.literal('Locationforecast 2.0'),
    licenseUri: z.string().url(),
    creditLine: z.string(),
    cached: z.boolean(),
    ageSeconds: z.number().optional(),
  }),
  location: z.object({
    lat: z.number(),
    lon: z.number(),
    altitude: z.number().optional(),
    elevationUsed: z.number().optional(),
  }),
  timeWindow: z.object({
    from: z.string().datetime(),
    to: z.string().datetime(),
  }),
  hours: z.array(WeatherPointSchema),
  notes: z
    .array(z.string())
    .optional()
    .describe('E.g. that the location is outside the Nordic region (coarser global model)'),
});

export type LocationForecastOutput = z.infer<
  typeof LocationForecastOutputSchema
>;

/**
 * MET API Locationforecast response types (complete format)
 */
interface MetInstant {
  details: {
    air_temperature?: number;
    wind_speed?: number;
    wind_speed_of_gust?: number;
    wind_from_direction?: number;
    relative_humidity?: number;
    dew_point_temperature?: number;
    cloud_area_fraction?: number;
    cloud_area_fraction_low?: number;
    cloud_area_fraction_medium?: number;
    cloud_area_fraction_high?: number;
    fog_area_fraction?: number;
    apparent_air_temperature?: number;
    air_pressure_at_sea_level?: number;
    ultraviolet_index_clear_sky?: number;
    air_temperature_percentile_10?: number;
    air_temperature_percentile_90?: number;
  };
}

interface MetNext1Hours {
  summary?: {
    symbol_code: string;
  };
  details?: {
    precipitation_amount?: number;
    precipitation_amount_min?: number;
    precipitation_amount_max?: number;
    probability_of_precipitation?: number;
    probability_of_thunder?: number;
  };
}

interface MetTimeseries {
  time: string;
  data: {
    instant: MetInstant;
    next_1_hours?: MetNext1Hours;
    next_6_hours?: MetNext1Hours;
    next_12_hours?: MetNext1Hours;
  };
}

interface MetLocationForecastResponse {
  type: string;
  geometry: {
    type: string;
    coordinates: [number, number, number]; // [lon, lat, elevation]
  };
  properties: {
    meta: {
      updated_at: string;
      units: Record<string, string>;
    };
    timeseries: MetTimeseries[];
  };
}

/**
 * Transform MET API response to normalized weather points
 */
function transformMetResponse(
  metResponse: MetLocationForecastResponse,
  timeWindow: ResolvedTimeWindow,
  resolution: 'hourly' | '3-hourly',
  includeProbabilistic: boolean
): WeatherPoint[] {
  const points: WeatherPoint[] = [];

  for (const entry of metResponse.properties.timeseries) {
    // Filter by time window
    if (!isWithinTimeWindow(entry.time, timeWindow)) {
      continue;
    }

    const instant = entry.data.instant.details;
    const next1h = entry.data.next_1_hours;

    // Get symbol code from next_1_hours, fallback to next_6_hours or next_12_hours
    const symbolCode =
      next1h?.summary?.symbol_code ||
      entry.data.next_6_hours?.summary?.symbol_code ||
      entry.data.next_12_hours?.summary?.symbol_code ||
      'unknown';

    // Convert precipitation amount (mm) to rate (mm/h)
    // MET gives precipitation_amount for next 1 hour period
    const precipitationRate = next1h?.details?.precipitation_amount;

    const point: WeatherPoint = {
      time: entry.time,
      air_temperature: instant.air_temperature ?? 0,
      air_temperature_unit: 'C',
      wind_speed: instant.wind_speed ?? 0,
      wind_speed_unit: 'm/s',
      wind_direction: instant.wind_from_direction,
      wind_direction_unit:
        instant.wind_from_direction !== undefined ? 'degrees' : undefined,
      precipitation_rate: precipitationRate,
      precipitation_unit: precipitationRate !== undefined ? 'mm/h' : undefined,
      relative_humidity: instant.relative_humidity,
      relative_humidity_unit:
        instant.relative_humidity !== undefined ? '%' : undefined,
      cloud_area_fraction: instant.cloud_area_fraction,
      cloud_area_fraction_unit:
        instant.cloud_area_fraction !== undefined ? '%' : undefined,
      cloud_area_fraction_low: instant.cloud_area_fraction_low,
      cloud_area_fraction_low_unit:
        instant.cloud_area_fraction_low !== undefined ? '%' : undefined,
      cloud_area_fraction_medium: instant.cloud_area_fraction_medium,
      cloud_area_fraction_medium_unit:
        instant.cloud_area_fraction_medium !== undefined ? '%' : undefined,
      cloud_area_fraction_high: instant.cloud_area_fraction_high,
      cloud_area_fraction_high_unit:
        instant.cloud_area_fraction_high !== undefined ? '%' : undefined,
      fog_area_fraction: instant.fog_area_fraction,
      fog_area_fraction_unit:
        instant.fog_area_fraction !== undefined ? '%' : undefined,
      dew_point_temperature: instant.dew_point_temperature,
      dew_point_temperature_unit:
        instant.dew_point_temperature !== undefined ? 'C' : undefined,
      wind_speed_of_gust: instant.wind_speed_of_gust,
      wind_speed_of_gust_unit:
        instant.wind_speed_of_gust !== undefined ? 'm/s' : undefined,
      precipitation_rate_min: next1h?.details?.precipitation_amount_min,
      precipitation_rate_max: next1h?.details?.precipitation_amount_max,
      probability_of_precipitation: next1h?.details?.probability_of_precipitation,
      probability_of_precipitation_unit:
        next1h?.details?.probability_of_precipitation !== undefined ? '%' : undefined,
      probability_of_thunder: next1h?.details?.probability_of_thunder,
      probability_of_thunder_unit:
        next1h?.details?.probability_of_thunder !== undefined ? '%' : undefined,
      apparent_air_temperature: instant.apparent_air_temperature,
      apparent_air_temperature_unit:
        instant.apparent_air_temperature !== undefined ? 'C' : undefined,
      air_pressure_at_sea_level: instant.air_pressure_at_sea_level,
      air_pressure_at_sea_level_unit:
        instant.air_pressure_at_sea_level !== undefined ? 'hPa' : undefined,
      ultraviolet_index_clear_sky: instant.ultraviolet_index_clear_sky,
      symbol_code: symbolCode,
    };

    // Add probabilistic data if requested
    if (includeProbabilistic) {
      point.air_temperature_p10 = instant.air_temperature_percentile_10;
      point.air_temperature_p90 = instant.air_temperature_percentile_90;
    }

    points.push(point);
  }

  // Down-sample to 3-hourly if requested
  if (resolution === '3-hourly') {
    return points.filter((_, index) => index % 3 === 0);
  }

  return points;
}

/**
 * Generate human-readable text summary
 */
function generateSummary(
  location: Coordinate,
  timeWindow: { from: string; to: string },
  hours: WeatherPoint[]
): string {
  if (hours.length === 0) {
    return `No forecast data available for ${location.lat.toFixed(2)}°N, ${location.lon.toFixed(2)}°E.`;
  }

  const temps = hours.map((h) => h.air_temperature);
  const minTemp = Math.min(...temps);
  const maxTemp = Math.max(...temps);
  const avgWindSpeed = (
    hours.reduce((sum, h) => sum + h.wind_speed, 0) / hours.length
  ).toFixed(1);

  const fromDate = new Date(timeWindow.from);
  const toDate = new Date(timeWindow.to);
  const durationHours = Math.round(
    (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60)
  );

  return `Forecast for ${location.lat.toFixed(2)}°N, ${location.lon.toFixed(2)}°E covering ${durationHours} hours: temperatures ${minTemp.toFixed(1)}°C to ${maxTemp.toFixed(1)}°C, average wind speed ${avgWindSpeed} m/s. ${hours.length} data points available.`;
}

/**
 * Location Forecast Tool Handler
 */
export async function handleLocationForecast(
  input: LocationForecastInput,
  proxyClient: ProxyClient
): Promise<CallToolResult> {
  try {
    logger.debug('Location forecast tool called', {
      location: input.location,
      resolution: input.resolution,
    });

    // Resolve time window
    const timeWindow = resolveTimeWindow(input.timeWindow);

    // Build API URL
    const params = new URLSearchParams({
      lat: input.location.lat.toString(),
      lon: input.location.lon.toString(),
    });

    if (input.location.altitude !== undefined) {
      params.append('altitude', input.location.altitude.toString());
    }

    // "complete" adds cloud layers, fog, dew point, gusts, probabilities,
    // UV, "feels like" temperature, pressure and percentiles
    const path = `/weatherapi/locationforecast/2.0/complete?${params.toString()}`;

    // Call MET API via proxy
    const response = await proxyClient.fetch<MetLocationForecastResponse>(
      path
    );

    // Extract elevation used
    const elevationUsed = response.data.geometry.coordinates[2];

    // Transform response
    const hours = transformMetResponse(
      response.data,
      timeWindow,
      input.resolution,
      input.includeProbabilistic
    );

    if (hours.length === 0) {
      const series = response.data.properties.timeseries;
      throw createNoDataInWindowError(
        timeWindow,
        series.length > 0
          ? { from: series[0].time, to: series[series.length - 1].time }
          : undefined
      );
    }

    // Forecast quality depends on the region
    const modelNote = globalModelNote(input.location.lat, input.location.lon);

    // Build source metadata
    const sourceMetadata = buildSourceMetadata(
      'Locationforecast 2.0',
      response.cache
    );

    // Build structured output
    const output: LocationForecastOutput = {
      source: {
        provider: 'MET Norway' as const,
        product: 'Locationforecast 2.0' as const,
        licenseUri: sourceMetadata.licenseUri,
        creditLine: sourceMetadata.creditLine,
        cached: sourceMetadata.cached,
        ageSeconds: sourceMetadata.ageSeconds,
      },
      location: {
        lat: input.location.lat,
        lon: input.location.lon,
        altitude: input.location.altitude,
        elevationUsed,
      },
      timeWindow,
      hours,
      notes: modelNote ? [modelNote] : undefined,
    };

    // Generate text summary
    const summary = [generateSummary(input.location, timeWindow, hours), modelNote]
      .filter(Boolean)
      .join('\n');

    logger.info('Location forecast tool completed', {
      location: input.location,
      dataPoints: hours.length,
      cached: response.cache.cached,
    });

    return buildToolResponse(output, summary);
  } catch (error) {
    logger.error('Location forecast tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });

    // Re-throw WeatherError as-is
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      'message' in error
    ) {
      return buildErrorResponse(error as any);
    }

    // Wrap unexpected errors
    return buildErrorResponse(
      createWeatherError(
        'INTERNAL_ERROR',
        'An unexpected error occurred while fetching forecast data.',
        {
          error: error instanceof Error ? error.message : String(error),
        }
      )
    );
  }
}
