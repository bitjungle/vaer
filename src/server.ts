/**
 * Shared MCP server factory
 * Creates and configures the MCP server with all tools, resources, and prompts
 * Can be used by both stdio and HTTP transports
 */

import { McpServer } from "@modelcontextprotocol/server";
import { logger } from './domain/logger.js';
import type { ServerConfig } from './config/env.js';
import { ProxyClient } from './domain/proxy-client.js';
import { FrostClient } from './domain/frost-client.js';
import { PlacesDB } from './places/db.js';
import { wrapTool } from './domain/tool-wrapper.js';

// Resource imports
import {
  LICENSE_RESOURCE_URI,
  LICENSE_RESOURCE_NAME,
  LICENSE_RESOURCE_DESCRIPTION,
  readLicenseResource,
} from './resources/license.js';
import {
  PRODUCTS_RESOURCE_URI,
  PRODUCTS_RESOURCE_NAME,
  PRODUCTS_RESOURCE_DESCRIPTION,
  readProductsResource,
} from './resources/products.js';
import {
  UNITS_RESOURCE_URI,
  UNITS_RESOURCE_NAME,
  UNITS_RESOURCE_DESCRIPTION,
  readUnitsResource,
} from './resources/units.js';
import {
  EXAMPLES_RESOURCE_NAME,
  EXAMPLES_RESOURCE_DESCRIPTION,
  readExamplesResource,
} from './resources/examples.js';
import {
  PLACES_LICENSE_URI,
  PLACES_LICENSE_NAME,
  PLACES_LICENSE_DESCRIPTION,
  readPlacesLicenseResource,
} from './resources/places-license.js';
import {
  GAZETTEER_INFO_URI,
  GAZETTEER_INFO_NAME,
  GAZETTEER_INFO_DESCRIPTION,
  readGazetteerInfoResource,
} from './resources/places-info.js';

// Prompt imports
import {
  PLAN_OUTDOOR_EVENT_PROMPT_NAME,
  PLAN_OUTDOOR_EVENT_PROMPT_DESCRIPTION,
  PlanOutdoorEventArgsSchema,
  getPlanOutdoorEventPrompt,
} from './prompts/plan-outdoor-event.js';
import {
  CHECK_MARINE_TRIP_PROMPT_NAME,
  CHECK_MARINE_TRIP_PROMPT_DESCRIPTION,
  CheckMarineTripArgsSchema,
  getCheckMarineTripPrompt,
} from './prompts/check-marine-trip.js';
import {
  AIR_QUALITY_ADVICE_PROMPT_NAME,
  AIR_QUALITY_ADVICE_PROMPT_DESCRIPTION,
  AirQualityAdviceArgsSchema,
  getAirQualityAdvicePrompt,
} from './prompts/air-quality-advice.js';

// Tool imports
import {
  LocationForecastInputSchema,
  LocationForecastOutputSchema,
  handleLocationForecast,
} from './tools/location-forecast.js';
import {
  NowcastInputSchema,
  NowcastOutputSchema,
  handleNowcast,
} from './tools/nowcast.js';
import {
  AirQualityInputSchema,
  AirQualityOutputSchema,
  handleAirQuality,
} from './tools/air-quality.js';
import {
  MarineConditionsInputSchema,
  MarineConditionsOutputSchema,
  handleMarineConditions,
} from './tools/marine-conditions.js';
import {
  RecentObservationsInputSchema,
  RecentObservationsOutputSchema,
  handleRecentObservations,
} from './tools/recent-observations.js';
import { AlertsInputSchema, AlertsOutputSchema, handleGetAlerts } from './tools/alerts.js';
import { SunMoonInputSchema, SunMoonOutputSchema, handleSunMoon } from './tools/sun-moon.js';
import { SERVER_INSTRUCTIONS } from './server-instructions.js';
import { SkyClient } from './domain/sky-client.js';
import {
  SkyVisibleInputSchema,
  SkyVisibleOutputSchema,
  handleSkyVisible,
} from './tools/sky-visible.js';
import { SkyChartInputSchema, SkyChartOutputSchema, handleSkyChart } from './tools/sky-chart.js';
import { SkyEventsInputSchema, SkyEventsOutputSchema, handleSkyEvents } from './tools/sky-events.js';
import {
  AssessOutdoorActivityInputSchema,
  AssessOutdoorActivityOutputSchema,
  handleAssessOutdoorActivity,
} from './tools/assess-outdoor-activity.js';
import {
  AssessStargazingInputSchema,
  AssessStargazingOutputSchema,
  handleAssessStargazing,
} from './tools/assess-stargazing.js';
import {
  AssessMarineTripInputSchema,
  AssessMarineTripOutputSchema,
  handleAssessMarineTrip,
} from './tools/assess-marine-trip.js';
import {
  PlaceResolveInputSchema,
  PlaceResolveOutputSchema,
} from './places/schemas.js';
import { handlePlaceResolve } from './tools/places-resolve.js';

/**
 * Long-lived dependencies shared by every server instance. Created once at
 * startup: the HTTP transport builds a fresh McpServer per request (as the
 * SDK recommends for stateless serving), and must not reopen the places
 * database each time.
 */
export interface ServerDependencies {
  proxyClient: ProxyClient;
  frostClient: FrostClient;
  placesDB: PlacesDB | null;
  /** Astronomy sidecar (vaer-sky); sky tools are offered only when set */
  skyClient?: SkyClient | null;
}

export function createServerDependencies(config: ServerConfig): ServerDependencies {
  const proxyClient = new ProxyClient(config.metnoProxyBaseUrl, config.metnoTimeoutMs);

  const frostClient = new FrostClient({
    baseUrl: config.frostBaseUrl,
    clientId: config.frostClientId,
    timeout: config.frostTimeoutMs,
  });

  // Places database for Norwegian place resolution; optional
  let placesDB: PlacesDB | null = null;
  try {
    placesDB = new PlacesDB(config.placesDbPath);
    logger.info('PlacesDB initialized successfully');
  } catch (error) {
    logger.warn('PlacesDB not available - places_resolve_name tool will be disabled', {
      error,
    });
  }

  const skyClient = config.skyServiceUrl
    ? new SkyClient(config.skyServiceUrl, config.skyTimeoutMs)
    : null;
  if (!skyClient) {
    logger.info('SKY_SERVICE_URL not set - sky tools disabled');
  }

  return { proxyClient, frostClient, placesDB, skyClient };
}

/**
 * Create and configure an MCP server with all tools, resources, and prompts.
 * Cheap to call: used as the per-request/per-connection factory by the
 * transports. Returns the server not yet connected to any transport.
 */
export function createMcpServer(
  config: ServerConfig,
  deps: ServerDependencies
): McpServer {
  const { proxyClient, frostClient, placesDB } = deps;
  const skyClient = deps.skyClient ?? null;

  const server = new McpServer(
    {
      name: config.serverName,
      title: 'VÆR',
      version: config.serverVersion,
      description:
        'Weather data from MET Norway for Norway and the Nordic region, with a focus on amateur astronomy, and Norwegian place names from Kartverket.',
      websiteUrl: 'https://github.com/bitjungle/vaer',
    },
    {
      // Tool, resource and prompt lists never change at runtime
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  // Register base weather resources
  server.registerResource(
    LICENSE_RESOURCE_NAME,
    LICENSE_RESOURCE_URI,
    {
      title: 'MET Norway License and Credit',
      description: LICENSE_RESOURCE_DESCRIPTION,
      mimeType: 'text/markdown',
    },
    () => readLicenseResource()
  );

  logger.debug('Registered license resource', { uri: LICENSE_RESOURCE_URI });

  server.registerResource(
    PRODUCTS_RESOURCE_NAME,
    PRODUCTS_RESOURCE_URI,
    {
      title: 'MET Products Used',
      description: PRODUCTS_RESOURCE_DESCRIPTION,
      mimeType: 'application/json',
    },
    () => readProductsResource()
  );

  logger.debug('Registered products resource', { uri: PRODUCTS_RESOURCE_URI });

  server.registerResource(
    UNITS_RESOURCE_NAME,
    UNITS_RESOURCE_URI,
    {
      title: 'Units',
      description: UNITS_RESOURCE_DESCRIPTION,
      mimeType: 'application/json',
    },
    () => readUnitsResource()
  );

  logger.debug('Registered units resource', { uri: UNITS_RESOURCE_URI });

  server.registerResource(
    EXAMPLES_RESOURCE_NAME,
    'weather://examples/en',
    {
      title: 'Example Queries',
      description: EXAMPLES_RESOURCE_DESCRIPTION,
      mimeType: 'application/json',
    },
    () => readExamplesResource('en')
  );

  logger.debug('Registered examples resource', { uri: 'weather://examples/en' });

  // Register weather data tools
  server.registerTool(
    'weather_get_location_forecast',
    {
      title: 'Location Forecast',
      description:
        'Get weather forecast from MET Norway Locationforecast: worldwide, best quality in the Nordic region (coarser global model elsewhere; the response then says so). Returns hourly weather data including temperature and "feels like" temperature, wind and gusts, precipitation with its likely range and probability, thunder probability, humidity and dew point, air pressure, UV index, total cloud cover plus low/medium/high cloud layers, fog, and conditions. Hourly for about 2.5 days, then 6-hourly up to about 10 days.',
      inputSchema: LocationForecastInputSchema,
      outputSchema: LocationForecastOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_get_location_forecast', async (args: unknown) => {
      const input = LocationForecastInputSchema.parse(args);
      return handleLocationForecast(input, proxyClient);
    })
  );

  logger.debug('Registered location forecast tool');

  server.registerTool(
    'weather_get_nowcast',
    {
      title: 'Nowcast (next 2 hours)',
      description:
        'Get 2-hour short-term precipitation forecast for Nordic region using MET Norway Nowcast API. Optimized for answering "will it rain in the next 2 hours?"',
      inputSchema: NowcastInputSchema,
      outputSchema: NowcastOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_get_nowcast', async (args: unknown) => {
      const input = NowcastInputSchema.parse(args);
      return handleNowcast(input, proxyClient);
    })
  );

  logger.debug('Registered nowcast tool');

  server.registerTool(
    'weather_get_air_quality',
    {
      title: 'Air Quality',
      description:
        'Get air quality forecast and AQI (Air Quality Index) for Norwegian locations using MET Norway Air Quality API. Includes pollutant levels (PM2.5, PM10, NO2, O3) and health advice.',
      inputSchema: AirQualityInputSchema,
      outputSchema: AirQualityOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_get_air_quality', async (args: unknown) => {
      const input = AirQualityInputSchema.parse(args);
      return handleAirQuality(input, proxyClient);
    })
  );

  logger.debug('Registered air quality tool');

  server.registerTool(
    'weather_get_marine_conditions',
    {
      title: 'Marine Conditions',
      description:
        'Get marine weather conditions for coastal Norway only (Oslo Fjord and Western Norway) using MET Norway Oceanforecast API. Returns wave height, water temperature, currents, and risk assessment for different vessel types.',
      inputSchema: MarineConditionsInputSchema,
      outputSchema: MarineConditionsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_get_marine_conditions', async (args: unknown) => {
      const input = MarineConditionsInputSchema.parse(args);
      return handleMarineConditions(input, proxyClient);
    })
  );

  logger.debug('Registered marine conditions tool');

  // Frost requires a client ID; without one the tool would always fail,
  // so it is only offered when configured
  if (config.frostClientId) {
    server.registerTool(
      'weather_get_recent_observations',
      {
        title: 'Recent Observations',
        description:
          'Get recent observed weather data from MET Norway Frost API (weather stations in Norway and Svalbard). Returns actual measurements from weather stations including temperature, wind, precipitation, and more. Supports both station ID and coordinate-based queries.',
        inputSchema: RecentObservationsInputSchema,
        outputSchema: RecentObservationsOutputSchema,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      wrapTool('weather_get_recent_observations', async (args: unknown) => {
        const input = RecentObservationsInputSchema.parse(args);
        return handleRecentObservations(input, frostClient);
      })
    );

    logger.debug('Registered recent observations tool');
  } else {
    logger.debug('Skipping weather_get_recent_observations (FROST_CLIENT_ID not set)');
  }

  server.registerTool(
    'weather_get_alerts',
    {
      title: 'Weather Warnings',
      description:
        'Get official MET Norway weather warnings (MetAlerts) for a location in Norway, Norwegian sea areas or Svalbard: e.g. wind/gale, snow, ice, rain and flooding, avalanche danger, storm surge, forest fire danger. Returns event, awareness level (yellow/orange/red), validity period, affected area, description, instructions and consequences, most serious first. Optional timeWindow limits to warnings valid in that period. Use places_resolve_name first for place names.',
      inputSchema: AlertsInputSchema,
      outputSchema: AlertsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_get_alerts', async (args: unknown) => {
      const input = AlertsInputSchema.parse(args);
      return handleGetAlerts(input, proxyClient);
    })
  );

  logger.debug('Registered weather alerts tool');

  server.registerTool(
    'weather_get_sun_moon',
    {
      title: 'Sun and Moon',
      description:
        'Get sun and moon data for any place in the world and dates (up to 31 days, any year), beyond the weather forecast range: sunrise, sunset, day length, civil/nautical/astronomical twilight, the astronomical darkness of each night and how many of its hours are moon-free, moonrise, moonset, moon phase and illumination, plus dates of new moon, first quarter, full moon and last quarter. Use for planning dark-sky observing around the new moon, or daylight questions. Times are UTC. Use places_resolve_name first for place names.',
      inputSchema: SunMoonInputSchema,
      outputSchema: SunMoonOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_get_sun_moon', async (args: unknown) => {
      const input = SunMoonInputSchema.parse(args);
      return handleSunMoon(input, proxyClient);
    })
  );

  logger.debug('Registered sun and moon tool');

  // Register service tools
  server.registerTool(
    'weather_assess_outdoor_activity_window',
    {
      title: 'Outdoor Activity Planner',
      description:
        'Assess weather conditions for outdoor activities (worldwide, best quality in the Nordic region; includes MET warnings in Norway). Scores each hour based on activity-specific thresholds (temperature, wind, precipitation) and identifies best time windows. Supports running, cycling, hiking, kids playground, commuting, or custom preferences.',
      inputSchema: AssessOutdoorActivityInputSchema,
      outputSchema: AssessOutdoorActivityOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_assess_outdoor_activity_window', async (args: unknown) => {
      const input = AssessOutdoorActivityInputSchema.parse(args);
      return handleAssessOutdoorActivity(input, proxyClient);
    })
  );

  logger.debug('Registered assess outdoor activity tool');

  server.registerTool(
    'weather_assess_stargazing_window',
    {
      title: 'Stargazing Planner',
      description:
        'Assess conditions for stargazing or telescope observing at a location (worldwide, best quality in the Nordic region; includes MET warnings in Norway). For each night: sunset, sunrise, astronomical darkness (dusk/dawn), moonrise, moonset, moon phase and illumination. Rates each dark hour (excellent/good/fair/poor) from cloud cover (incl. high cloud), fog, moonlight, darkness and wind, flags dew risk on optics, and lists the best windows. Target deep_sky (needs full darkness, no moon) or planets_moon. Times are UTC. Use places_resolve_name first for place names.',
      inputSchema: AssessStargazingInputSchema,
      outputSchema: AssessStargazingOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_assess_stargazing_window', async (args: unknown) => {
      const input = AssessStargazingInputSchema.parse(args);
      return handleAssessStargazing(input, proxyClient, skyClient);
    })
  );

  logger.debug('Registered assess stargazing tool');

  // Astronomy tools, backed by the vaer-sky service (Skyfield, Starplot)
  if (skyClient) {
    const sky = skyClient;

    server.registerTool(
      'sky_get_visible_objects',
      {
        title: "What's Up Tonight",
        description:
          "List what is worth observing during a night from a place: planets, the Moon and Messier objects (galaxies, clusters, nebulae) that rise above a minimum altitude, with when and in which direction each is highest, ranked brightest first, together with MET's cloud forecast for the same hours. Default window: tonight's darkness, falling back to nautical or civil twilight on bright Nordic summer nights. Times are UTC. Use places_resolve_name first for place names.",
        inputSchema: SkyVisibleInputSchema,
        outputSchema: SkyVisibleOutputSchema,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      wrapTool('sky_get_visible_objects', async (args: unknown) => {
        const input = SkyVisibleInputSchema.parse(args);
        return handleSkyVisible(input, sky, proxyClient);
      })
    );

    server.registerTool(
      'sky_get_chart',
      {
        title: 'Sky Chart',
        description:
          'Draw a star chart as an image: the sky above the horizon in one direction (default south), the whole sky overhead, or a target (Messier object, planet or the Moon) as seen through a telescope or binoculars with a given focal length and eyepiece. Shows stars, constellations, the Milky Way, Messier objects, planets and the Moon with its phase. Default time: the middle of tonight\'s darkness.',
        inputSchema: SkyChartInputSchema,
        outputSchema: SkyChartOutputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      wrapTool('sky_get_chart', async (args: unknown) => {
        const input = SkyChartInputSchema.parse(args);
        return handleSkyChart(input, sky);
      })
    );

    server.registerTool(
      'sky_get_events',
      {
        title: 'Sky Events',
        description:
          "List astronomical events for a place and period (up to 400 days): new and full moons, lunar eclipses, planet oppositions, greatest elongations of Mercury and Venus, and meteor shower peaks with the Moon's brightness, each marked as observable or not from the place (e.g. too low or too bright at Nordic latitudes). Events in the next days include MET's cloud forecast for that night. Times are UTC.",
        inputSchema: SkyEventsInputSchema,
        outputSchema: SkyEventsOutputSchema,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      wrapTool('sky_get_events', async (args: unknown) => {
        const input = SkyEventsInputSchema.parse(args);
        return handleSkyEvents(input, sky, proxyClient);
      })
    );

    logger.debug('Registered sky tools');
  }

  server.registerTool(
    'weather_assess_marine_trip_risk',
    {
      title: 'Marine Trip Risk',
      description:
        'Assess risk for marine trips along a route in coastal Norway (Oslo Fjord and Western Norway). Evaluates marine conditions at multiple waypoints, identifies risk hotspots, includes official MET weather warnings (e.g. gale) for the route, and provides overall trip risk assessment with recommendations. Supports different vessel types.',
      inputSchema: AssessMarineTripInputSchema,
      outputSchema: AssessMarineTripOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrapTool('weather_assess_marine_trip_risk', async (args: unknown) => {
      const input = AssessMarineTripInputSchema.parse(args);
      return handleAssessMarineTrip(input, proxyClient);
    })
  );

  logger.debug('Registered assess marine trip risk tool');

  // Register places tool and resources (Phase 7)
  if (placesDB) {
    const db = placesDB;
    server.registerTool(
      'places_resolve_name',
      {
        title: 'Norwegian Place Search',
        description:
          'Resolve Norwegian place names to geographic coordinates using Kartverket Stedsnavn (official place names register). Returns ranked matches with confidence scores. Use this before weather tools when user provides a Norwegian place name instead of coordinates.',
        inputSchema: PlaceResolveInputSchema,
        outputSchema: PlaceResolveOutputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      wrapTool('places_resolve_name', async (args: unknown) => {
        const input = PlaceResolveInputSchema.parse(args);
        return handlePlaceResolve(input, db);
      })
    );

    logger.debug('Registered places_resolve_name tool');

    server.registerResource(
      PLACES_LICENSE_NAME,
      PLACES_LICENSE_URI,
      {
        title: 'Kartverket Place Names License',
        description: PLACES_LICENSE_DESCRIPTION,
        mimeType: 'text/markdown',
      },
      () => readPlacesLicenseResource()
    );

    logger.debug('Registered places license resource', { uri: PLACES_LICENSE_URI });

    server.registerResource(
      GAZETTEER_INFO_NAME,
      GAZETTEER_INFO_URI,
      {
        title: 'Place Database Info',
        description: GAZETTEER_INFO_DESCRIPTION,
        mimeType: 'application/json',
      },
      () => readGazetteerInfoResource(db)
    );

    logger.debug('Registered gazetteer info resource', { uri: GAZETTEER_INFO_URI });
  } else {
    logger.debug('Skipping places_resolve_name tool registration (database not available)');
  }

  // Register prompts
  server.registerPrompt(
    PLAN_OUTDOOR_EVENT_PROMPT_NAME,
    {
      title: 'Plan an Outdoor Event',
      description: PLAN_OUTDOOR_EVENT_PROMPT_DESCRIPTION,
      argsSchema: PlanOutdoorEventArgsSchema,
    },
    async (args: unknown) => {
      const input = PlanOutdoorEventArgsSchema.parse(args);
      return getPlanOutdoorEventPrompt(input);
    }
  );

  logger.debug('Registered plan_outdoor_event prompt');

  server.registerPrompt(
    CHECK_MARINE_TRIP_PROMPT_NAME,
    {
      title: 'Check a Marine Trip',
      description: CHECK_MARINE_TRIP_PROMPT_DESCRIPTION,
      argsSchema: CheckMarineTripArgsSchema,
    },
    async (args: unknown) => {
      const input = CheckMarineTripArgsSchema.parse(args);
      return getCheckMarineTripPrompt(input);
    }
  );

  logger.debug('Registered check_marine_trip prompt');

  server.registerPrompt(
    AIR_QUALITY_ADVICE_PROMPT_NAME,
    {
      title: 'Air Quality Advice',
      description: AIR_QUALITY_ADVICE_PROMPT_DESCRIPTION,
      argsSchema: AirQualityAdviceArgsSchema,
    },
    async (args: unknown) => {
      const input = AirQualityAdviceArgsSchema.parse(args);
      return getAirQualityAdvicePrompt(input);
    }
  );

  logger.debug('Registered air_quality_advice prompt');

  logger.debug('MCP server instance created', {
    resources: placesDB ? 7 : 5,
  });

  return server;
}
