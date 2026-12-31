/**
 * MCP protocol conformance tests for the server.
 *
 * Exercises the real McpServer through the SDK: a 2025-era client over an
 * in-memory transport, and 2026-07-28 (stateless) requests through the
 * HTTP handler. MET is replaced by a stub proxy client.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createMcpServer, type ServerDependencies } from './server.js';
import type { ServerConfig } from './config/env.js';
import type { ProxyClient } from './domain/proxy-client.js';
import type { FrostClient } from './domain/frost-client.js';
import type { SkyClient } from './domain/sky-client.js';

const config = {
  serverName: 'vaer-metno',
  serverVersion: '0.1.0',
} as ServerConfig;

/** Stub MET: only the Sunrise 3.0 moon endpoint is needed here */
const proxyClient = {
  fetch: async (path: string) => {
    const date = new URLSearchParams(path.split('?')[1]).get('date') ?? '2027-01-07';
    return {
      data: {
        properties: {
          moonrise: { time: `${date}T09:00+00:00` },
          moonset: { time: `${date}T14:00+00:00` },
          high_moon: { time: `${date}T11:30+00:00`, disc_centre_elevation: 5, visible: true },
          low_moon: { time: `${date}T23:30+00:00`, disc_centre_elevation: -60, visible: false },
          moonphase: 355,
        },
      },
      status: 200,
      headers: new Headers(),
      cache: { cached: true, ageSeconds: 10 },
    };
  },
} as unknown as ProxyClient;

const deps: ServerDependencies = {
  proxyClient,
  frostClient: {} as FrostClient,
  placesDB: null,
};

const SUN_MOON_ARGS = {
  location: { lat: 59.21, lon: 9.61 },
  startDate: '2027-01-07',
  days: 1,
};

describe('MCP server (2025-era client, in memory)', () => {
  let client: Client;

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(config, deps).connect(serverTransport);
    client = new Client({ name: 'conformance-test', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
  });

  it('identifies itself and sends instructions', () => {
    expect(client.getServerVersion()).toMatchObject({
      name: 'vaer-metno',
      title: 'VÆR',
      websiteUrl: 'https://github.com/bitjungle/vaer',
    });
    expect(client.getInstructions()).toContain('Norway and the Nordic region');
  });

  it('declares title, read-only annotations and an output schema for every tool', async () => {
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(9);
    for (const tool of tools) {
      expect(tool.name, tool.name).toMatch(/^(weather|places|sky)_[a-z_]+$/);
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe('boolean');
      expect(tool.outputSchema?.type, tool.name).toBe('object');
    }
  });

  it('offers observations only when Frost is configured', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain('weather_get_recent_observations');
  });

  it('gives resources and prompts titles', async () => {
    const { resources } = await client.listResources();
    const { prompts } = await client.listPrompts();
    expect(resources.length).toBeGreaterThan(0);
    expect(prompts.length).toBeGreaterThan(0);
    for (const item of [...resources, ...prompts]) {
      expect(item.title, item.name).toBeTruthy();
    }
  });

  it('returns structured content that passes output validation', async () => {
    const result = await client.callTool({ name: 'weather_get_sun_moon', arguments: SUN_MOON_ARGS });
    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as { days: unknown[]; source: { cached: boolean } };
    expect(output.days).toHaveLength(1);
    expect(output.source.cached).toBe(true);
  });

  it('reports invalid arguments as a tool execution error the model can fix', async () => {
    const result = await client.callTool({
      name: 'weather_get_sun_moon',
      arguments: { ...SUN_MOON_ARGS, days: 40 },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('days');
  });

  it('uses current tool names in prompts', async () => {
    const prompt = await client.getPrompt({
      name: 'plan_outdoor_event',
      // Prompt arguments are always strings in MCP
      arguments: { locationName: 'Skien', lat: '59.21', lon: '9.61', date: '2027-01-07', activityType: 'hiking' },
    });
    const text = JSON.stringify(prompt.messages);
    expect(text).toContain('weather_assess_outdoor_activity_window');
    expect(text).not.toMatch(/weather\.(get|assess)_/);
  });
});

describe('MCP server (2026-07-28, stateless HTTP handler)', () => {
  const handler = createMcpHandler(() => createMcpServer(config, deps));
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'conformance-test', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };

  async function send(method: string, params: Record<string, unknown> = {}, name?: string) {
    const response = await handler.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': method,
          ...(name ? { 'Mcp-Name': name } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
      })
    );
    const text = await response.text();
    const data = text.startsWith('{')
      ? JSON.parse(text)
      : JSON.parse(text.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    return { status: response.status, data };
  }

  it('answers server/discover with version, capabilities and instructions', async () => {
    const { status, data } = await send('server/discover');
    expect(status).toBe(200);
    expect(data.result.supportedVersions).toContain('2026-07-28');
    expect(data.result.capabilities.tools).toEqual({ listChanged: false });
    expect(data.result.instructions).toContain('Norway and the Nordic region');
  });

  it('serves tools/call statelessly and identifies the server', async () => {
    const { status, data } = await send(
      'tools/call',
      { name: 'weather_get_sun_moon', arguments: SUN_MOON_ARGS },
      'weather_get_sun_moon'
    );
    expect(status).toBe(200);
    expect(data.result.resultType).toBe('complete');
    expect(data.result.isError).toBeFalsy();
    expect(data.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('vaer-metno');
  });
});

describe('MCP server with the astronomy service (stubbed)', () => {
  let client: Client;
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const visibleObject = {
    id: 'jupiter', name: 'Jupiter', kind: 'planet', type: 'planet', magnitude: -2.4,
    max_altitude: 44.5, max_altitude_time: '2027-01-07T02:15:00Z', direction_at_max: 'S',
    above_min_from: '2027-01-06T21:00:00Z', above_min_to: '2027-01-07T05:00:00Z',
    moon_separation: 132.6, constellation: null, common_name: null,
  };
  const skyClient = {
    postJson: async (path: string) => {
      if (path === '/visible') return { objects: [visibleObject] };
      if (path === '/events') {
        return {
          events: [
            { type: 'opposition', time: '2027-02-19T12:00:00Z', title: 'Mars at opposition', details: { planet: 'Mars' }, visible_from_location: true },
            { type: 'lunar_eclipse', time: '2027-07-18T16:00:00Z', title: 'Penumbral lunar eclipse', details: {}, visible_from_location: false },
          ],
        };
      }
      return { points: [] };
    },
    postBinary: async () => PNG,
  } as unknown as SkyClient;

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(config, { ...deps, skyClient }).connect(serverTransport);
    client = new Client({ name: 'conformance-test', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
  });

  it('offers the sky tools with metadata', async () => {
    const { tools } = await client.listTools();
    const sky = tools.filter((t) => t.name.startsWith('sky_'));
    expect(sky.map((t) => t.name).sort()).toEqual(['sky_get_chart', 'sky_get_events', 'sky_get_visible_objects']);
    expect(sky.find((t) => t.name === 'sky_get_chart')?.annotations?.openWorldHint).toBe(false);
  });

  it('returns visible objects that pass output validation', async () => {
    const result = await client.callTool({ name: 'sky_get_visible_objects', arguments: { location: { lat: 59.21, lon: 9.61 } } });
    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as { objects: Array<{ name: string }>; window: { darkness: string } };
    expect(output.objects[0].name).toBe('Jupiter');
    expect(['astronomical', 'nautical', 'civil', 'none']).toContain(output.window.darkness);
  });

  it('returns a chart as image content', async () => {
    const result = await client.callTool({
      name: 'sky_get_chart',
      arguments: { location: { lat: 59.21, lon: 9.61 }, kind: 'horizon', time: '2027-01-06T21:00:00Z' },
    });
    expect(result.isError).toBeFalsy();
    const image = (result.content as Array<{ type: string; data?: string; mimeType?: string }>).find((c) => c.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    expect(Buffer.from(image!.data!, 'base64').equals(PNG)).toBe(true);
  });

  it('requires a target for optic charts', async () => {
    const result = await client.callTool({ name: 'sky_get_chart', arguments: { location: { lat: 59.21, lon: 9.61 }, kind: 'optic' } });
    expect(result.isError).toBe(true);
  });

  it('leaves out events that cannot be seen from the place by default', async () => {
    const result = await client.callTool({
      name: 'sky_get_events',
      arguments: { location: { lat: 59.21, lon: 9.61 }, startDate: '2027-01-01', days: 365 },
    });
    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as { events: Array<{ type: string }>; notes: string[] };
    expect(output.events.map((e) => e.type)).toEqual(['opposition']);
    expect(output.notes.join(' ')).toContain('1 event(s) not observable');
  });
});
