/**
 * Sky Chart Tool
 * Star charts drawn by vaer-sky (Starplot) and returned as MCP image
 * content: the sky above the horizon in one direction, the whole sky
 * overhead, or a target through a telescope or binoculars.
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { SkyClient } from '../domain/sky-client.js';
import { buildErrorResponse } from '../domain/response-builder.js';
import { createWeatherError, isWeatherError } from '../domain/error-handler.js';
import { logger } from '../domain/logger.js';
import { findDarkWindow } from '../domain/astronomy.js';
import { CoordinateSchema, LanguageSchema, SourceMetadataSchema } from '../domain/schemas/common.js';
import { SKY_SOURCE, darknessNote } from './sky-common.js';

const DIRECTIONS = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 } as const;

export const OpticSchema = z
  .object({
    type: z.enum(['reflector', 'refractor', 'binoculars']).default('reflector'),
    focalLength: z.number().positive().optional().describe('Telescope focal length in mm'),
    eyepieceFocalLength: z.number().positive().optional().describe('Eyepiece focal length in mm'),
    eyepieceFov: z.number().positive().optional().describe('Eyepiece apparent field of view in degrees'),
    magnification: z.number().positive().optional().describe('Binoculars magnification, e.g. 10'),
    fov: z
      .number()
      .positive()
      .optional()
      .describe('Binoculars true field of view in degrees, as printed on them (e.g. 6.5 for typical 10x50)'),
  })
  .describe(
    'Telescope (focal lengths and eyepiece field of view) or binoculars (magnification and field of view). Default: 1200 mm reflector (200 mm Dobsonian) with a 25 mm, 52° eyepiece.'
  );

const DEFAULT_OPTIC = { type: 'reflector', focalLength: 1200, eyepieceFocalLength: 25, eyepieceFov: 52 } as const;

export const SkyChartInputSchema = z.object({
  location: CoordinateSchema,
  kind: z
    .enum(['horizon', 'zenith', 'optic'])
    .default('horizon')
    .describe('horizon: sky above the horizon in one direction; zenith: whole sky overhead; optic: a target through a telescope or binoculars'),
  time: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe('ISO 8601 time (Z or UTC offset). Default: the middle of tonight\'s darkness.'),
  direction: z
    .enum(['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'])
    .default('S')
    .describe('Horizon chart direction (default S, where objects are highest as seen from the Nordic countries)'),
  target: z
    .string()
    .optional()
    .describe('Optic chart target: a Messier object (e.g. "M42"), a planet (e.g. "Jupiter") or "Moon"'),
  optic: OpticSchema.optional(),
  language: LanguageSchema,
});

export type SkyChartInput = z.infer<typeof SkyChartInputSchema>;

export const SkyChartOutputSchema = z.object({
  source: SourceMetadataSchema,
  location: z.object({ lat: z.number(), lon: z.number() }),
  kind: z.enum(['horizon', 'zenith', 'optic']),
  time: z.string(),
  direction: z.string().optional(),
  target: z.string().optional(),
  optic: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  image_mime_type: z.literal('image/png'),
  notes: z.array(z.string()),
  summary: z.string(),
});

export type SkyChartOutput = z.infer<typeof SkyChartOutputSchema>;

/**
 * Sky Chart Tool Handler
 */
export async function handleSkyChart(input: SkyChartInput, skyClient: SkyClient): Promise<CallToolResult> {
  try {
    const { lat, lon } = input.location;
    const notes: string[] = [];

    let time: Date;
    if (input.time) {
      time = new Date(input.time);
    } else {
      const window = findDarkWindow(lat, lon, new Date());
      time = new Date((window.from.getTime() + window.to.getTime()) / 2);
      const note = darknessNote(window);
      if (note) notes.push(note);
    }

    if (input.kind === 'optic' && !input.target) {
      throw createWeatherError('INVALID_INPUT', 'Optic charts need a target, e.g. "M42", "Jupiter" or "Moon".');
    }
    const optic = input.kind === 'optic' ? { ...DEFAULT_OPTIC, ...input.optic } : undefined;

    const png = await skyClient.postBinary('/chart', {
      kind: input.kind,
      lat,
      lon,
      time: time.toISOString(),
      azimuth: DIRECTIONS[input.direction],
      target: input.target,
      optic: optic && {
        type: optic.type,
        focal_length: optic.focalLength,
        eyepiece_focal_length: optic.eyepieceFocalLength,
        eyepiece_fov: optic.eyepieceFov,
        magnification: optic.magnification,
        // Starplot expects the apparent field: true field x magnification
        fov: optic.fov && optic.magnification ? optic.fov * optic.magnification : undefined,
      },
    });

    const when = `${time.toISOString().slice(0, 16)} UTC`;
    const what =
      input.kind === 'horizon'
        ? `Sky above the horizon looking ${input.direction}`
        : input.kind === 'zenith'
          ? 'Whole sky overhead'
          : optic!.type === 'binoculars'
            ? `${input.target} through ${optic!.magnification}x binoculars (${optic!.fov}° field)`
            : `${input.target} through a ${optic!.type} (${optic!.focalLength} mm, ${optic!.eyepieceFocalLength} mm eyepiece = ${Math.round(optic!.focalLength! / optic!.eyepieceFocalLength!)}x)`;
    const summary = [`${what} from ${lat.toFixed(2)}°N, ${lon.toFixed(2)}°E at ${when}.`, ...notes].join('\n');

    const output: SkyChartOutput = {
      source: { ...SKY_SOURCE },
      location: { lat, lon },
      kind: input.kind,
      time: time.toISOString(),
      direction: input.kind === 'horizon' ? input.direction : undefined,
      target: input.target,
      optic: optic && Object.fromEntries(Object.entries(optic).filter(([, v]) => v !== undefined)),
      image_mime_type: 'image/png',
      notes,
      summary,
    };

    logger.info('Sky chart tool completed', { location: input.location, kind: input.kind, bytes: png.length });

    return {
      content: [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: summary },
      ],
      structuredContent: output,
    };
  } catch (error) {
    logger.error('Sky chart tool error', {
      error: error instanceof Error ? error.message : String(error),
      location: input.location,
    });
    if (isWeatherError(error)) {
      return buildErrorResponse(error);
    }
    return buildErrorResponse(
      createWeatherError('INTERNAL_ERROR', 'An unexpected error occurred while drawing the chart.', {
        error: error instanceof Error ? error.message : String(error),
      })
    );
  }
}
