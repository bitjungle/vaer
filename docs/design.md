# Opinionated Weather + Places MCP Server

## 1. Purpose & Scope

### 1.1 Mission

Provide an **opinionated MCP server** that exposes **high-level weather tools** and **Norwegian place name resolution** backed by:

* **MET Norway's Weather API** (`api.met.no`) via `metno-proxy` (Nginx reverse proxy + cache).([api.met.no][1])
* **Kartverket Stedsnavn** (Norwegian place name register) via local SQLite gazetteer.

The server targets the **MCP spec revision `2026-07-28`** (stateless; `server/discover`) and still serves clients on the 2025 revisions (`initialize` handshake), exposing **tools, resources, and prompts** over **stdio** and **Streamable HTTP** with the official TypeScript SDK v2 (`@modelcontextprotocol/server`).

This unified server enables complete "weather in <place>" workflows within a single MCP integration:

1. Resolve Norwegian place names to coordinates (e.g., "Bergen" → 60.39°N, 5.32°E)
2. Fetch weather data for those coordinates
3. Return grounded, properly attributed answers

### 1.1a Audiences

VÆR provides **quality data from MET** to two audiences:

* **People interested in the weather in general**: forecasts, official warnings, air quality and marine conditions, for any place in Norway by name.
* **Amateur astronomers** in particular: cloud cover by layer, fog, dew and wind, astronomical darkness, sunrise/sunset, moonrise/moonset and moon phase, combined in `weather_assess_stargazing_window`.

Which MET products and fields serve these goals, and which are unused or unavailable, is tracked in [MET API Usage](met-api-usage.md).

### 1.1b Geographic Focus

VÆR follows MET's focus: **Norway and the Nordic region**. The server makes this explicit to the model in three layers, rather than relying on it to know MET's coverage:

1. **Server instructions** (`src/server-instructions.ts`, sent in the MCP `initialize` result): purpose, which tools cover which area, how to combine tools, UTC times, attribution.
2. **Tool descriptions** state each tool's coverage. This matters most, since every client shows descriptions to the model, while not all clients use server instructions.
3. **Responses:** tools limited to an area return `OUT_OF_COVERAGE` outside it. Worldwide tools built on Locationforecast (`weather_get_location_forecast`, the outdoor and stargazing assessments) add a note outside the Nordic region (`globalModelNote()`), where MET uses a coarser global model instead of its high-resolution Nordic model.

| Coverage | Tools |
|---|---|
| Norway | `places_resolve_name`, `weather_get_air_quality`, `weather_get_alerts` (+ sea areas, Svalbard), `weather_get_recent_observations` (stations in Norway and Svalbard) |
| Coastal Norway | `weather_get_marine_conditions`, `weather_assess_marine_trip_risk` |
| Nordic region | `weather_get_nowcast` |
| Worldwide, best in the Nordic region | `weather_get_location_forecast`, `weather_assess_outdoor_activity_window`, `weather_assess_stargazing_window` |
| Worldwide, same accuracy everywhere | `weather_get_sun_moon` |

### 1.2 Non-Goals

* Not a full clone of all `api.met.no` endpoints; aviation and specialist products are out of scope.
* No geocoding outside Norway (places module is Norway-only).
* No long-term historical analytics (Frost access is limited to "recent observations").
* No data from outside MET (e.g. astronomical seeing, light pollution, aurora forecasts) without a deliberate decision; see the roadmap.

---

## 2. High-Level Architecture

### 2.1 Components

```text
MCP Client (Claude Desktop, IDE, custom app)
        │  (JSON-RPC over stdio / HTTP)
        ▼
  Weather+Places MCP Server
        ├─ Domain: weather (MET-backed)
        │    │  (HTTP, internal)
        │    ▼
        │  metno-proxy (Nginx: cache, UA, rate limit)
        │    │  (HTTPS)
        │    ▼
        │  api.met.no (MET Norway Weather API)
        │
        ├─ Domain: places (Norway gazetteer)
        │    │  (local SQLite query)
        │    ▼
        │  data/places.db (Stedsnavn-derived)
        │
        └─ Domain: sky (optional; sky_* tools, stargazing extras)
             │  (HTTP, internal)
             ▼
           vaer-sky (Python: Skyfield, Starplot; ephemeris + catalogs in image)
```

* **MCP Server** (unified, single process)

  * Implements MCP server lifecycle and capabilities (tools/resources/prompts).([modelcontextprotocol.io][3])
  * Uses TypeScript SDK `@modelcontextprotocol/sdk` with `zod` for schema validation.([GitHub][4])
  * Two domain modules:
    * `weather/` – All MET-related logic and tools
    * `places/` – Stedsnavn ETL, gazetteer querying, place resolution

* **metno-proxy**

  * Handles User-Agent requirements, caching, optional rate limiting, and health checks.
  * Only internal traffic between MCP server and proxy.

* **MET Weather API**

  * VÆR uses Locationforecast 2.0, Nowcast 2.0, Airqualityforecast 0.1, Oceanforecast 2.0, MetAlerts 2.0 and Sunrise 3.0 through the proxy, and Frost (observations, separate service).([api.met.no][5])

* **vaer-sky** (`sky/`, optional)

  * Python service (FastAPI) on the internal Docker network, like `metno-proxy`: positions of planets, the Moon and Messier objects (Skyfield, JPL DE440s), events (eclipses, oppositions, elongations, meteor showers) and star charts (Starplot, PNG).
  * The JPL ephemeris and Starplot's catalogs are downloaded at image build time; no external calls at runtime.
  * Without `SKY_SERVICE_URL` the `sky_*` tools are not registered and the stargazing assessment falls back to MET moonrise/moonset.

* **Places Database** (`data/places.db`)

  * Read-only SQLite database with 31,839 Norwegian place records
  * FTS5 full-text search index for fuzzy matching
  * Derived from Kartverket Stedsnavn via offline ETL pipeline
  * Never requires network access

### 2.2 Transports

* **stdio**: For local CLI / desktop integrations. `serveStdio(factory)`; the opening exchange decides whether a connection speaks 2026-07-28 or a 2025 revision.
* **Streamable HTTP**: For web or remote clients. `createMcpHandler(factory)` serves both eras from `/mcp` with a **fresh server per request** (stateless), mounted with `createMcpExpressApp` (Host/Origin validation). GET and DELETE return 405. Shared dependencies (proxy client, places database) are created once and passed to the factory (`createServerDependencies`).

Both transports MUST expose identical capabilities.

---

## 3. Functional Requirements

### 3.1 Weather Capabilities

1. **Location Forecasts**

   * Short/medium-range forecast up to 9 days using Locationforecast/2.0 `complete` JSON.([api.met.no][6])
2. **Nowcast**

   * High-frequency (5-min) precipitation/conditions up to 2 hours for Nordic coordinates.([api.met.no][7])
3. **Air Quality**

   * Air quality index and key pollutants for Norwegian locations via Airqualityforecast.([api.met.no][8])
4. **Recent Observations**

   * Recent temperature / wind / precipitation via Frost (limited to last N days/hours).([api.met.no][5])
5. **Marine Conditions (Coastal/Nearshore)**

   * Waves, water temperature and currents via Oceanforecast 2.0 (Oslo Fjord and Western Norway).([api.met.no][5])
6. **Sun and Moon**

   * Sun position computed locally (`src/domain/astronomy.ts`), since Sunrise 3.0 has no twilight times; moonrise, moonset and phase from Sunrise 3.0.
7. **Weather Warnings**

   * Official MET warnings via MetAlerts 2.0 (JSON, filtered by position) for Norway, Norwegian sea areas and Svalbard.

### 3.2 Opinionated "Service" Features

* **Hourly comfort scoring** for outdoor activities.
* **Stargazing assessment**: each dark hour rated for telescope observing from clouds (incl. high cloud), fog, moonlight, darkness and wind, with dew risk and per-night sun and moon times.
* **Marine trip risk assessment** with simple thresholds.
* Normalized, consistent units (°C, m/s, mm/h, etc.).
* Optional probability fields if available (e.g. percentiles from Locationforecast).([MET Weather API][9])

### 3.3 Places Capabilities (Norway-only)

1. **Place Name Resolution**

   * Resolve Norwegian place names to coordinates using Kartverket Stedsnavn register
   * Supports fuzzy matching and Norwegian characters (æ, ø, å)
   * FTS5 full-text search for flexible name matching
   * Confidence scoring and disambiguation support

2. **Coverage**

   * 31,839 Norwegian places (as-built)
   * Place types: cities (by), towns (tettsted), villages (bygdelagBygd), districts (bydel), settlements (tettbebyggelse), farms (gard)
   * Municipality and county metadata
   * Coordinates in WGS84 (EPSG:4326)

3. **Runtime Behavior**

   * Local SQLite database (6.09 MB)
   * No network calls required
   * Read-only queries (~5ms latency)
   * Graceful degradation if database unavailable (places tool not registered)

---

## 4. Non-Functional Requirements

1. **Compliance with MET terms**

   * Always set a **non-generic User-Agent** (handled by Nginx) and respect rate limits.([api.met.no][1])
   * Expose licensing and crediting info as an MCP resource (see §7).([api.met.no][1])
2. **Performance**

   * Target p95 < 300ms for forecast tools for cached requests.
   * Use proxy cache to reduce load and latency.
3. **Reliability**

   * Graceful degradation when `api.met.no` is unavailable (stale cache + clear error output).
4. **Localization**

   * Support `language` parameter (ISO language code, default `en`) for textual summaries.
5. **Security**

   * Support pluggable authentication for HTTP transport (none/api-key/jwt), at MCP layer.
   * No secrets in tool arguments or structured outputs.
6. **Observability**

   * Structured logging, correlation IDs, minimal metrics (latency, error rate, cache hit ratio).

---

## 5. Data & Domain Model

### 5.1 Core Concepts

* **Coordinate**: `{ lat: number; lon: number; altitude?: number }`
* **TimeWindow**:

  * `kind: "absolute" | "relative"` (informational)
  * `from` / `to` ISO 8601 timestamps with `Z` or a UTC offset, or a `preset` (`next_24h`, `next_48h`, `next_7d`, `full_available`) starting now.
  * Resolved by `resolveTimeWindow()` in `src/domain/time-window.ts`, shared by all tools:
    * `from`/`to` take precedence over `preset`
    * Only `from`: from → from + 48 h. Only `to`: now → to
    * Nothing given: now → now + 48 h
    * `to` not after `from` → `INVALID_INPUT`
  * Tools return the data points inside the window. If none exist (window in the past or beyond the forecast range), they return `INVALID_INPUT` with the available range.
  * The resolved window (UTC, `Z`) is echoed in the response's `timeWindow`.
* **WeatherPoint** (hourly):

  * `time`
  * `air_temperature` (°C)
  * `wind_speed` (m/s)
  * `wind_direction` (deg)
  * `precipitation_rate` (mm/h)
  * `relative_humidity` (%), `dew_point_temperature` (°C)
  * `cloud_area_fraction` (%), plus `cloud_area_fraction_low` / `_medium` / `_high` (%)
  * `fog_area_fraction` (%) and `wind_speed_of_gust` (m/s), hourly part of the forecast only
  * `probability_of_precipitation` and `probability_of_thunder` (%, next hour), `precipitation_rate_min` / `_max` (mm/h), `ultraviolet_index_clear_sky`: hourly part only
  * `apparent_air_temperature` (°C, "feels like") and `air_pressure_at_sea_level` (hPa)
  * `symbol_code` (MET icon code)
  * Optionally (`includeProbabilistic`): `air_temperature_p10` / `_p90`
* **ComfortScore**

  * `score: "good" | "ok" | "poor"`
  * `reason: string`
  * Detailed factors: `temperature_ok`, `wind_ok`, `precipitation_ok`, `darkness_ok` (if sunrise/sunset is added later).
* **MarineConditions**

  * `significant_wave_height` (m)
  * `wind_speed` (m/s)
  * `wind_direction` (deg)
  * `risk_level: "low" | "medium" | "high"`

All units follow MET defaults (metric) with explicit unit annotations in structured outputs, so the LLM never has to guess.

### 5.2 Places Data Model

* **Place** (resolved location):

  * `ssr_id: string` (Stedsnavn register ID)
  * `primary_name: string` (normalized Norwegian name)
  * `lat: number` (WGS84 latitude)
  * `lon: number` (WGS84 longitude)
  * `municipality_code?: string` (e.g., "4601")
  * `municipality_name?: string` (e.g., "Bergen")
  * `county_name?: string` (e.g., "Vestland")
  * `place_class: string` (city/town/village/farm/district/settlement)
  * `importance: number` (0-10 scoring for ranking)
  * `confidence: number` (0-1 match confidence)

* **Place Types** (as-built):

  * `city` (by) – Cities, highest importance (10.0)
  * `town` (tettsted) – Towns (8.0)
  * `district` (bydel) – Urban districts (7.0)
  * `village` (bygdelagBygd) – Villages (5.0)
  * `settlement` (tettbebyggelse) – Built-up areas (4.0)
  * `farm` (gard) – Farms (2.0)

* **Match Confidence**:

  * `1.0` – Exact match on primary name
  * `0.6-0.9` – FTS fuzzy match (ranked by SQLite rank score)
  * Adjusted by importance (municipality/county names boosted +2.0)

---

## 6. MCP Surface: Tools

Tools follow MCP's tools mechanism as described in the 2026-07-28 spec (name, title, description, annotations, input/output schemas, structured content).

### 6.1 General Design Rules

* **Naming**: `weather_*` for weather tools (e.g. `weather_get_location_forecast`) and `places_*` for place resolution (`places_resolve_name`). Underscores, not dots, for client compatibility.
* **Metadata**: every tool has a human-readable `title` and `annotations`: `readOnlyHint: true` (no tool changes anything) and `openWorldHint: true` for tools that call MET (false for `places_resolve_name`, which only reads the local database). Resources and prompts have titles too.
* **Schemas**: input and output schemas in `zod`, passed as `z.object(...)` to the SDK, which derives the JSON Schema. Every tool declares an `outputSchema`; the SDK validates `structuredContent` against it before sending (error results are exempt).
* **Results**: `structuredContent` (machine-readable) plus `content` with a brief human-readable summary for the model. We deliberately return a summary rather than the serialized JSON the spec suggests for backwards compatibility: clients that use `structuredContent` would otherwise get the data twice, and the summary is more useful to clients that don't.
* **Errors**: invalid arguments and expected failures (coverage, upstream errors, empty windows) are tool execution errors (`isError: true`) the model can act on; see §10.
* **Optional tools**: tools whose backing service isn't configured are not registered (`places_resolve_name` without `places.db`, `weather_get_recent_observations` without `FROST_CLIENT_ID`), so the model never sees a tool that can only fail.
* **Prompt arguments** are strings in MCP; numeric prompt arguments (coordinates) are coerced.
* **Idempotency**: All tools are pure functions (no persistent state changes).

---

### 6.2 Tool: `weather.get_location_forecast`

**Purpose**
Retrieve an opinionated hourly forecast using Locationforecast/2.0 `complete` JSON, normalized to a simple time series.([api.met.no][6])

**Input schema (conceptual)**

```json
{
  "type": "object",
  "properties": {
    "location": {
      "type": "object",
      "required": ["lat", "lon"],
      "properties": {
        "lat": { "type": "number", "minimum": -90, "maximum": 90 },
        "lon": { "type": "number", "minimum": -180, "maximum": 180 },
        "altitude": { "type": "number", "minimum": -500, "maximum": 9000 }
      }
    },
    "timeWindow": {
      "type": "object",
      "properties": {
        "kind": { "enum": ["absolute", "relative"] },
        "from": { "type": "string", "format": "date-time" },
        "to": { "type": "string", "format": "date-time" },
        "preset": {
          "enum": ["next_24h", "next_48h", "next_7d", "full_available"]
        }
      },
      "additionalProperties": false
    },
    "resolution": {
      "enum": ["hourly", "3-hourly"],
      "default": "hourly"
    },
    "includeProbabilistic": {
      "type": "boolean",
      "default": false
    },
    "language": {
      "type": "string",
      "description": "BCP-47 language tag used only for textual summary",
      "default": "en"
    }
  },
  "required": ["location"]
}
```

**Output schema (conceptual)**

```json
{
  "type": "object",
  "properties": {
    "source": {
      "type": "object",
      "properties": {
        "provider": { "const": "MET Norway" },
        "product": { "const": "Locationforecast 2.0" },
        "licenseUri": { "type": "string", "format": "uri" },
        "creditLine": { "type": "string" },
        "cached": { "type": "boolean" },
        "ageSeconds": { "type": "number" }
      }
    },
    "location": {
      "type": "object",
      "properties": {
        "lat": { "type": "number" },
        "lon": { "type": "number" },
        "altitude": { "type": "number" },
        "elevationUsed": { "type": "number" }
      }
    },
    "timeWindow": {
      "type": "object",
      "properties": {
        "from": { "type": "string", "format": "date-time" },
        "to": { "type": "string", "format": "date-time" }
      }
    },
    "hours": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "time": { "type": "string", "format": "date-time" },
          "air_temperature": { "type": "number" },
          "air_temperature_unit": { "const": "C" },
          "wind_speed": { "type": "number" },
          "wind_speed_unit": { "const": "m/s" },
          "wind_direction": { "type": "number" },
          "precipitation_rate": { "type": "number" },
          "precipitation_unit": { "const": "mm/h" },
          "symbol_code": { "type": "string" },
          "air_temperature_p10": { "type": "number" },
          "air_temperature_p90": { "type": "number" }
        },
        "required": ["time", "air_temperature", "wind_speed", "symbol_code"]
      }
    }
  },
  "required": ["source", "location", "timeWindow", "hours"]
}
```

**Behavior**

* Maps to `GET /weatherapi/locationforecast/2.0/complete` on `metno-proxy`. `complete` (rather than `compact`) provides cloud layers, fog, dew point, gusts and percentiles.
* Applies optional down-sampling to `3-hourly` if requested.
* Populates `cached` and `ageSeconds` from proxy headers (e.g. `X-Proxy-Cache` and `Age`).
* Validates MET constraints (e.g., coordinates, altitude guidance).([MET Weather API][9])

---

### 6.3 Tool: `weather.get_nowcast`

**Purpose**
Two-hour immediate forecast for Nordic region; optimized for short-term precipitation and “do I get wet in the next 2 hours?”.([api.met.no][7])

**Inputs**

Similar to `get_location_forecast` but:

* `timeWindow` is optional and constrained to **max 2 hours ahead**.
* Fails fast if coordinates are outside Nowcast coverage.

**Output**

* Same normalized structure as `hours` above but only for `<= 2h` and with an extra field `precipitation_intensity_class` (`"none" | "light" | "moderate" | "heavy"`).

---

### 6.4 Tool: `weather.get_air_quality`

**Purpose**
Get air quality forecast and AQI for Norwegian locations.([api.met.no][8])

**Inputs**

```json
{
  "type": "object",
  "properties": {
    "lat": { "type": "number" },
    "lon": { "type": "number" },
    "timeWindow": { "...similar to above..." },
    "areaClass": {
      "enum": ["kommune", "delomrade", "grunnkrets", "fylke"],
      "description": "Optional; if omitted, service default is used."
    },
    "language": { "type": "string", "default": "en" }
  },
  "required": ["lat", "lon"]
}
```

**Output**

* Structured object with:

  * `aqi` (categorical index)
  * `aqi_numeric`
  * `dominant_pollutant`
  * `pollutants`: PM2.5, PM10, NO2, O3, etc. with unit `µg/m³`.
  * `advice` (short model-friendly text for vulnerable groups).

---

### 6.5 Tool: `weather.get_recent_observations`

**Purpose**
Fetch recent observed weather for a point or station, via Frost.([api.met.no][5])

**Inputs**

* `location`: either `{ lat, lon, radiusKm }` or `stationId`.
* `timeWindow`: limited to last N days (e.g., `<= 7`).
* `elements`: e.g., `["air_temperature", "wind_speed", "precipitation_amount"]`.

**Output**

* Normalized time series similar to forecast but with `source: "observations"` and station metadata (name, elevation).

---

### 6.6 Tool: `weather.get_marine_conditions`

**Purpose**
High-level marine summary for coastal regions using Oceanforecast 2.0.([api.met.no][5])

**Inputs**

* `location` (lat, lon) – must be within supported coastal region.
* `timeWindow` (max e.g. 48h).
* `vesselType`: `"kayak" | "small_sailboat" | "motorboat" | "ship"`.
* `language`.

**Output**

* Array of `MarineConditions` by hour:

  * `wind_speed`, `wind_direction`, `wave_height`, `wave_period`, etc.
  * `risk_level` computed from thresholds based on vessel type.
  * `notes`: e.g. “Strong gusts from the west; not recommended for small craft.”

---

### 6.6a Tool: `weather_get_alerts`

**Purpose**
Official MET Norway weather warnings for a position.

**Inputs**

* `location` – must be within the MetAlerts area (Norway, Norwegian sea areas, Svalbard; `isMetAlertsArea()`, 56–82°N, 0–35°E), otherwise `OUT_OF_COVERAGE`.
* Optional `timeWindow` – only warnings whose validity overlaps it. Default: all current and upcoming warnings.
* `language` – `no`/`nb`/`nn` give Norwegian text from MET, anything else English.

**Behavior**

* Calls `GET /weatherapi/metalerts/2.0/current.json?lat=…&lon=…&lang=…` on `metno-proxy` (JSON; no CAP-XML parsing). Polygon geometry is not returned.
* Sorted by awareness level (red, orange, yellow), then start time.

**Output**

* `alerts: [{ id, event, event_name, title, area, awareness_level ("yellow" | "orange" | "red"), severity, certainty, geographic_domain ("land" | "marine"), valid_from, valid_to, description, instruction, consequences, trigger_level, web }]`, plus `lastChange` and `source`.

**In assessments**

* `weather_assess_outdoor_activity_window`, `weather_assess_stargazing_window` and `weather_assess_marine_trip_risk` add warnings that overlap their window (`alerts`, compact form) and list them in the summary. Best effort: outside the MetAlerts area nothing is fetched, and if MET is unavailable the assessment still returns, with a note.

---

### 6.6b Tool: `weather_get_sun_moon`

**Purpose**
Sun and moon for any place and dates, beyond the forecast range: planning dark-sky observing around the new moon, and daylight questions.

**Inputs**

* `location`, `language`.
* `startDate` (`YYYY-MM-DD`, UTC; default today) and `days` (1–31, default 7).

**Data**

* Sun computed locally (`src/domain/astronomy.ts`): sunrise, sunset, civil/nautical/astronomical dawn and dusk, solar noon elevation. Each day runs from solar midnight to solar midnight.
* Moon from MET Sunrise 3.0 `moon` via `src/domain/moon.ts`: one call per date plus one, sequential and paced (250 ms after the first 8 calls) to stay within the proxy rate limit. A 31-day request takes about 10 s uncached.

**Output**

* `days: [{ date, sun_status ("normal" | "midnight_sun" | "polar_night"), sunrise, sunset, day_length_hours, solar_noon_elevation, civil_dawn, civil_dusk, nautical_dawn, nautical_dusk, astronomical_dawn, astronomical_dusk, dark_night: { from, to, hours, moon_free_hours } | null, moonrise, moonset, moon_phase, moon_phase_degrees, moon_illumination }]`
* `dark_night` is the astronomical darkness of the night starting that evening (solar noon to next solar noon); `moon_free_hours` is the part with the moon below the horizon.
* `moon_phases: [{ phase, approximate_time }]`: new moon, first quarter, full moon and last quarter in the range, interpolated from MET's daily phase angle (within a few hours).
* All times UTC; cache metadata from the moon responses.

---

### 6.7 Tool: `weather.assess_outdoor_activity_window`

**Purpose**
Opinionated “service” tool: given an activity and time window, compute comfort scores.

**Inputs**

* `activity`: `"running" | "cycling" | "hiking" | "kids_playground" | "commuting" | "custom"`.
* `location`, `timeWindow`, `language`.
* Optional `preferences` (e.g., `minTemp`, `maxTemp`, `maxWind`, `avoidRain`).

**Behavior**

* Internally calls `get_location_forecast` (and optionally `get_nowcast` for next 2h).
* Applies deterministic rules:

  * Running: prefer temperature 5–20°C, wind < 10 m/s, no heavy rain.
  * Kids playground: prefer > 5°C, no heavy rain, moderate wind.
* A thunder probability of 30% or more makes an hour `poor` ("thunder risk"), for safety.
* Returns hourly list of `ComfortScore` (with precipitation and thunder probability) + recommended best slots.

**Output**

* `slots: [{ time, score, reason }]`.
* `summary`: recommended time ranges.

---

### 6.7a Tool: `weather_assess_stargazing_window`

**Purpose**
Opinionated "service" tool for amateur astronomers: is it worth taking the telescope out, and when?

**Inputs**

* `location`, `timeWindow` (default: next 48 h), `language`.
* `target`: `"deep_sky"` (default; needs astronomical darkness, no moon, good transparency) or `"planets_moon"` (tolerates nautical twilight and moonlight).

**Data**

* Clouds (total, high), fog, dew point, temperature, wind and gusts from `weather_get_location_forecast` (Locationforecast `complete`).
* Sun position computed locally (`src/domain/astronomy.ts`, NOAA algorithm, checked against MET Sunrise 3.0): sunset, sunrise, astronomical dusk/dawn (sun at −18°). Sunrise 3.0 has no twilight times.
* Moonrise, moonset and phase from MET Sunrise 3.0 `moon` (one call per date, `offset=+00:00`); illumination derived from the phase angle.

**Behavior**

* Nights run from local solar noon to the next solar noon, so polar night and midnight sun are handled.
* Each hour dark enough for the target is rated `excellent | good | fair | poor`; the worst factor decides:
  * poor: cloud > 60%, fog > 20% or precipitation
  * fair: cloud > 30%, gusts > 12 m/s; deep sky also high cloud > 50%, moon up and > 50% lit, or astronomical twilight
  * good: cloud > 10%, gusts > 8 m/s; deep sky also high cloud > 20% or moon up and > 15% lit; planets also nautical twilight
* Dew/frost risk on optics (temperature within 2 °C of the dew point) is flagged without changing the rating.
* Seeing, transparency and light pollution are not forecast by MET; this is stated in `notes`.

**Output**

* `nights: [{ night_of, sunset, sunrise, astronomical_dusk, astronomical_dawn, astronomical_darkness, lowest_sun_elevation, moonrise, moonset, moon_phase, moon_illumination, dark_hours_assessed, clear_dark_hours, best_rating }]`
* `slots: [{ time, rating, darkness, sun_elevation, moon_up, moon_illumination, cloud_area_fraction, cloud_area_fraction_high, fog_area_fraction, air_temperature, dew_point_temperature, dew_risk, wind_speed, wind_speed_of_gust, reasons }]` with unit fields
* `bestWindows` (consecutive excellent/good hours, longest first), `notes`, `summary`. All times UTC.

---

### 6.7b Sky tools (`sky_*`, with vaer-sky)

Astronomy that MET does not provide, combined with MET's cloud forecast. Built for Nordic conditions: bright summer nights, polar night, low planets.

* **Darkness windows** (`findDarkWindow()` in `src/domain/astronomy.ts`): tonight's astronomical darkness, falling back to nautical or civil twilight on bright Nordic nights, and to the four hours around solar midnight under the midnight sun (`darkness: "none"`). On bright nights the deep-sky magnitude limit tightens (nautical 6, civil/none 4).
* **`sky_get_visible_objects`** ("What's Up Tonight"): planets, the Moon and Messier objects reaching `minAltitude` (default 25°) in the window, with highest altitude, time, compass direction and angle to the Moon; planets first, then deep-sky objects by magnitude. Adds MET's hourly cloud cover for the window (average, clear hours ≤ 30%).
* **`sky_get_chart`**: PNG star chart as MCP image content: `horizon` (one direction, default south), `zenith`, or `optic` (a Messier object, planet or the Moon through a reflector, refractor or binoculars; default 1200 mm reflector with a 25 mm, 52° eyepiece). Binoculars take the true field as printed; vaer converts to the apparent field Starplot expects. Default time: middle of tonight's darkness.
* **`sky_get_events`**: new/full moons, lunar eclipses, oppositions (Mars–Neptune), greatest elongations (Mercury, Venus; altitude at the end of civil twilight), meteor shower peaks (IMO solar longitudes, approximate; radiant altitude and moon illumination). Each event is marked observable or not from the place; by default only observable ones are returned. Events within 9 days get MET's cloud forecast for that night.
* **Stargazing integration**: `weather_assess_stargazing_window` uses the Moon's altitude per hour (moonlight counts above 5°) and lists up to 8 targets for the best window.
* **Attribution**: positions from Skyfield/JPL DE440s; catalogs and charts from Starplot (OpenNGC, Big Sky). Catalog licences must be credited.

---

### 6.8 Tool: `weather.assess_marine_trip_risk`

**Purpose**
Opinionated risk assessment for simple marine trips.

**Inputs**

* `route`: `[{ lat, lon }, ...]` (polyline) or `areaName`.
* `timeWindow`, `vesselType`, `language`.

**Behavior**

* Calls `get_marine_conditions` at key points along route (up to 5 sampled waypoints).
* Computes global risk levels (low/medium/high) + location/time hotspots.
* Fetches MET warnings (MetAlerts) at the start and end of the route for the window, deduplicated. Orange warnings raise the overall risk to at least `caution`, red to at least `dangerous`; the recommendation names the warnings.
* Outputs structured risk report, with `alerts` (compact) and warnings in the summary.

---

### 6.9 Tool: `weather.debug_raw_met_response` (optional debug only)

* Returns raw JSON/XML payload (truncated) for advanced debugging.
* Flagged as **debug** via MCP metadata so normal LLM flows ignore it.

---

### 6.10 Tool: `places.resolve_name`

**Purpose**
Resolve a Norwegian place name to one or more candidate locations with coordinates, using the local Kartverket Stedsnavn gazetteer.

**Input schema**

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "Norwegian place name to resolve (e.g., 'Bergen', 'Oslo', 'Tromsø')",
      "minLength": 1
    },
    "limit": {
      "type": "number",
      "description": "Maximum number of results to return",
      "minimum": 1,
      "maximum": 20,
      "default": 5
    }
  },
  "required": ["query"]
}
```

**Output schema**

```json
{
  "type": "object",
  "properties": {
    "query": { "type": "string" },
    "matches": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "ssr_id": { "type": "string" },
          "name": { "type": "string" },
          "lat": { "type": "number" },
          "lon": { "type": "number" },
          "municipality_name": { "type": "string" },
          "municipality_code": { "type": "string" },
          "county_name": { "type": "string" },
          "place_class": { "type": "string" },
          "importance": { "type": "number" },
          "confidence": { "type": "number" }
        },
        "required": ["ssr_id", "name", "lat", "lon", "place_class", "importance", "confidence"]
      }
    },
    "source": {
      "type": "object",
      "properties": {
        "provider": { "const": "Kartverket" },
        "dataset": { "const": "Stedsnavn (SSR)" },
        "licenseUri": { "type": "string" },
        "creditLine": { "type": "string" }
      }
    }
  },
  "required": ["query", "matches", "source"]
}
```

**Behavior (as-built)**

* Queries local SQLite database (`data/places.db`)
* Matching strategy:
  1. Exact match on `primary_name` (confidence = 1.0)
  2. FTS5 full-text search with ranking (confidence = 0.6-0.9)
  3. Results ordered by confidence DESC, then importance DESC
* Norwegian characters (æ, ø, å) handled correctly via unicode61 tokenizer
* Returns empty matches array if no results found (not an error)
* Typical query latency: ~5ms

**Usage Pattern**

When a user mentions a Norwegian place name without coordinates:

1. Call `places.resolve_name` with the place name
2. If exactly one match with confidence ≥ 0.8: use those coordinates
3. If multiple high-confidence matches: ask user to disambiguate using municipality/county
4. If no matches or all low confidence: ask user for clarification or nearby larger place
5. Once coordinates selected, call appropriate `weather.*` tool

---

## 7. MCP Resources

Resources expose static or dynamically generated content per MCP spec.([modelcontextprotocol.io][11])

### 7.1 `metno/license`

**URI**: `metno://license`

Contains:

* License text summary:

  * Data is CC-licensed + MET specific conditions.([api.met.no][1])
* Required credit line (string).
* Link to full license and usage terms.

This resource is **referenced in all tool outputs** via `licenseUri` and `creditLine`.

### 7.2 `metno/products`

**URI**: `metno://products`

JSON content summarizing **which MET APIs** are currently integrated:

* `locationforecast`, `nowcast`, `airqualityforecast`, `oceanforecast`, `metalerts`, `sunrise`, `frost`.
* Version numbers, coverage, links to documentation.([api.met.no][5])

### 7.3 `weather/units`

**URI**: `weather://units`

Specifies:

* Default units for each quantity.
* Any derived quantities (e.g. “feels_like” if added later) and formulas.

### 7.4 `weather/examples`

**URI pattern**: `weather://examples/{language}`

Contains curated example prompts and expected tool invocations for clients or humans to inspect.

### 7.5 `places/license/ssr`

**URI**: `places://license/ssr`

Contains:

* License for Kartverket Stedsnavn (SSR) dataset
* Required credit line: "Place names from Kartverket Stedsnavn (CC BY 4.0)"
* Link to full license: https://kartverk.no/api-og-data/lisens
* Data source: Norwegian Mapping Authority (Kartverket)

### 7.6 `places/gazetteer/info`

**URI**: `places://gazetteer/info`

Metadata about the places database:

* **dataset_version**: Stedsnavn source dataset identifier
* **projection_source**: EUREF89 UTM Zone 33 (EPSG:25833)
* **projection_runtime**: WGS84 (EPSG:4326)
* **record_count**: 31,839 (as-built)
* **build_date**: ISO timestamp of ETL execution
* **place_types**: List of included types with counts
* **coverage**: "Norway only"
* **database_size_mb**: 6.09

---

## 8. MCP Prompts

Prompts let the server expose recommended prompt templates/workflows.([modelcontextprotocol.io][12])

### 8.1 Prompt: `plan_outdoor_event`

* **Arguments**: `locationName` OR `lat`/`lon`, `date`, `timezone`, `activityType`.
* **Instructions**:

  * If `locationName` provided (Norwegian place):
    1. Call `places.resolve_name` to get coordinates
    2. Handle disambiguation if multiple matches
  * If `lat`/`lon` provided: use directly
  * Call `weather.assess_outdoor_activity_window` with `timeWindow` covering `date` (08:00–22:00 local).
  * Present 2–3 best time windows, with explicit mention of temperature, wind, precipitation.
  * Always mention "Forecast from MET Norway's Weather API".
  * If place name was resolved, mention "Location resolved using Kartverket Stedsnavn".

### 8.2 Prompt: `check_marine_trip`

* **Arguments**: `routeDescription`, `latStart`/`lonStart` OR `startPlaceName`, `latEnd`/`lonEnd` OR `endPlaceName`, `departureTime`, `vesselType`.
* **Instructions**:

  * If place names provided: resolve via `places.resolve_name` first
  * Call `weather.assess_marine_trip_risk`.
  * Explain low/medium/high segments.
  * Suggest postponing or adjusting route if high risk.

### 8.3 Prompt: `air_quality_advice`

* **Arguments**: `placeName` OR `lat`/`lon`, `date`, `hasAsthma`, `isPregnant`, `hasChildren`.
* **Instructions**:

  * If Norwegian `placeName` provided: resolve via `places.resolve_name`
  * Call `weather.get_air_quality`.
  * Provide simple, clear advice, especially for vulnerable groups.

---

## 9. Autocompletion (Completion Utilities)

MCP 2025 spec defines **completion** utilities for argument autocomplete.([modelcontextprotocol.io][13])

Design:

* **Completion: `places.location_completions`**

  * Given a partially typed Norwegian place name, return suggestions.
  * Uses internal `places.resolve_name` with fuzzy matching.
  * As-built: Norway-only place name suggestions.

* **Completion for prompts/tools**

  * Provide suggested `activityType` values, `vesselType`, etc.

This is optional v1 but the interfaces should be defined to avoid breaking changes when implemented later.

---

## 10. Error Handling & Contracts

### 10.1 Error Model

Use a structured error object in `structuredContent` and text content for clarity:

```json
{
  "error": {
    "code": "MET_API_UNAVAILABLE",
    "message": "MET Weather API is currently unavailable.",
    "retryable": true,
    "details": {
      "upstreamStatus": 503,
      "requestId": "..."
    }
  }
}
```

Standard codes include:

**Weather errors:**

* `INVALID_INPUT` – Invalid parameters
* `OUT_OF_COVERAGE` – Location outside API coverage (e.g., Nowcast outside Nordic area)
* `RATE_LIMITED` – Rate limit exceeded
* `MET_API_UNAVAILABLE` – Upstream MET API unavailable
* `INTERNAL_ERROR` – Server-side error

**Places errors:**

* `INVALID_INPUT` – Invalid query parameters
* `PLACES_DATABASE_UNAVAILABLE` – SQLite database not found or corrupted
* Note: Empty results (no matches) are NOT errors – returns empty `matches` array

Align these with MCP's general error semantics (JSON-RPC error codes plus additional fields where appropriate).([modelcontextprotocol.io][2])

### 10.2 Upstream Errors

* Map `403` from `api.met.no` to a clear message hinting at User-Agent / ToS issues (though this should not happen via proxy).([MET Weather API][14])
* Map `429`/`503` to `RATE_LIMITED` with `retryAfterSeconds` when available.

---

## 11. Rate Limiting, Caching & Freshness

### 11.1 Proxy Layer

* Nginx `limit_req` for per-client IP rate limiting (as in your current config).
* `proxy_cache` with separate TTLs:

  * 5–10 minutes for Locationforecast and Nowcast (aligned with MET docs and update cadence).([api.met.no][6])
  * 5–15 minutes for Airqualityforecast.
  * Longer TTL for static documentation endpoints if used.

### 11.2 MCP Layer

* Optional **per-session** or **per-API-key** limits:

  * e.g., 60 forecast requests / minute / key.
* When rate-limited, tools must:

  * Return `RATE_LIMITED` structured error.
  * Include `retryAfterSeconds` if known.

### 11.3 Freshness in Responses

* Expose:

  * `cached: boolean`
  * `ageSeconds: number`
  * `generatedAt: ISO timestamp`
* Allow clients to specify `minFreshSeconds` in tool inputs where strong freshness is needed (server may return error if cannot satisfy due to upstream or caching).

---

## 12. Observability & Diagnostics

### 12.1 Logging

* **Per request**:

  * `requestId` (global)
  * `sessionId` (from MCP transport where available)
  * Tool name
  * Input summary (sanitized)
  * Upstream URL (path only, no secrets)
  * `upstreamStatus`, latency, cache status
* **Log format**: structured JSON for easy indexing (e.g. `{"level": "info", "msg": "...", ...}`).

### 12.2 Metrics

* `mcp_tool_calls_total{tool_name, outcome}`
* `mcp_tool_latency_ms_bucket{tool_name}`
* `met_proxy_cache_status_total{status}` (HIT, MISS, STALE)
* Optionally export via Prometheus endpoint or logs.

### 12.3 Health Checks

* MCP-level `health` endpoint for HTTP transport:

  * Checks:

    * Server process alive
    * Can reach `metno-proxy` `/healthz`
  * No direct MCP tool; just HTTP health.

---

## 13. Security & Authentication

### 13.1 Transports

* **stdio**: assumed local / trusted; no auth.
* **Streamable HTTP**:

  * **DNS rebinding protection** (required by the spec): `Host` and `Origin` headers are validated against `localhost` plus `VAER_ALLOWED_HOSTS`; others get 403. Requests without `Origin` (non-browser clients) pass.
  * **Bind address** `VAER_HOST`, default `127.0.0.1` (local only); Docker sets `0.0.0.0` inside the container.
  * **No authentication yet**: suitable for a trusted network only. API key auth is on the roadmap.

### 13.2 Input Validation & Limits

* Strict `zod` validation + schema:

  * Bounds on `lat`, `lon`, `timeWindow` length, item counts.
* Put server-side hard caps (e.g., at most 200 hourly points returned per call) to avoid large payloads.

### 13.3 Privacy

* No personal identifiers stored beyond ephemeral logs.
* If clients pass location names that might include personal data, treat as ephemeral input only (no persistent storage).

---

## 14. Versioning & Compatibility

### 14.1 Protocol Version

* Server targets **MCP spec `2026-07-28`** and also serves 2025-era clients (`2025-11-25` back to `2024-11-05`, via `initialize`). The SDK negotiates the version; there is no version setting in VÆR's config.
* 2026-07-28 clients: `server/discover` advertises supported versions, capabilities (`listChanged: false`: lists never change), instructions and server identity; every result carries `io.modelcontextprotocol/serverInfo` in `_meta`.

### 14.2 API Versioning

* MCP server metadata:

  * `name: "vaer-metno"`, `title: "VÆR"`, `description`, `websiteUrl`
  * `version: "0.1.0"` (semantic versioning).
* **Breaking changes** (e.g., tool renames/removal) require major version bump.
* Prefer additive changes:

  * Add new optional fields/tools.
  * Avoid changing existing fields’ semantics.

---

## 15. Deployment & Configuration

### 15.1 Runtime Choices

* Language: **TypeScript** with MCP TypeScript SDK v2 (`@modelcontextprotocol/server`, `/node`, `/express`) + `zod` 4.
* Node.js: **Node 24+ LTS** (aligning with current MCP server templates).([GitHub][17])

### 15.2 Environment Configuration

* `METNO_PROXY_BASE_URL` (e.g. `http://metno-proxy:80`)
* `METNO_TIMEOUT_MS` (default e.g. 5000)
* `METNO_CONNECT_TIMEOUT_MS` (e.g. 1000–2000)
* `VAER_PORT` (enables the HTTP transport)
* `VAER_HOST` (HTTP bind address, default `127.0.0.1`)
* `VAER_ALLOWED_HOSTS` (comma-separated hostnames/IPs clients use to reach the HTTP transport; `localhost` is always allowed)
* `VAER_LOG_LEVEL`
* `FROST_CLIENT_ID` (enables `weather_get_recent_observations`)
* `PLACES_DB_PATH` (default `./data/places.db`)
* `SKY_SERVICE_URL` (enables the `sky_*` tools, e.g. `http://vaer-sky:8000`) and `SKY_TIMEOUT_MS` (default 20000)

### 15.3 Docker / K8s

* Deploy MCP server and `metno-proxy` in same network.
* MCP server only talks to public internet via `metno-proxy`.
* Optionally expose HTTP only internally and use stdio for local dev.

### 15.4 Places ETL Pipeline

The places database (`data/places.db`) is built via an offline ETL pipeline.

**Prerequisites:**

* Docker and Docker Compose
* Kartverket Stedsnavn PostGIS dump: `postgis/Basisdata_0000_Norge_25833_Stedsnavn_PostGIS.sql` (619 MB)

**Pipeline (as-built):**

```bash
cd scripts/etl
docker compose -f docker-compose.etl.yml up
```

**ETL Steps:**

1. **PostGIS Staging** (`postgis-staging` service)
   * PostgreSQL 18 + PostGIS 3.6 (Debian-based for ARM64 support)
   * Loads Stedsnavn dump (~60 seconds for 619 MB)
   * Database: `stedsnavn_staging` with ~1.09M records

2. **Transformation** (`02_transform.py`)
   * Finds Stedsnavn schema dynamically
   * Joins `sted_posisjon`, `stedsnavn`, `skrivemate`, `kommune` tables
   * Filters to populated place types: by, tettsted, bygdelagBygd, bydel, tettbebyggelse, gard
   * Reprojects from EPSG:25833 (UTM Zone 33) to EPSG:4326 (WGS84)
   * Extracts 36,007 candidate records

3. **SQLite Export** (`03_export_sqlite.py`)
   * Creates `data/places.db` (6.09 MB)
   * Inserts 31,839 unique places
   * Creates FTS5 index with unicode61 tokenizer for Norwegian characters
   * Adds metadata table with build info

**Runtime:**

* Total ETL duration: ~2.3 seconds (after initial PostGIS load)
* Database is read-only at runtime
* Graceful degradation: if `places.db` missing, places tool not registered

---

## 16. Future Extensions

Planned work is prioritised in the [roadmap](roadmap.md): next up are weather warnings (MetAlerts 2.0), sun and moon for any date (Sunrise 3.0), and the remaining Locationforecast fields (precipitation and thunder probability, UV index, "feels like" temperature). See [MET API Usage](met-api-usage.md) for the full picture of MET products.

---

[1]: https://api.met.no/?utm_source=chatgpt.com "Welcome to the MET Weather API"
[2]: https://modelcontextprotocol.io/specification/2026-07-28 "Specification"
[3]: https://modelcontextprotocol.io/specification/2026-07-28/server "Overview"
[4]: https://github.com/modelcontextprotocol/typescript-sdk "GitHub - modelcontextprotocol/typescript-sdk: The official TypeScript SDK for Model Context Protocol servers and clients"
[5]: https://api.met.no/weatherapi/documentation?utm_source=chatgpt.com "Interface documentation"
[6]: https://api.met.no/weatherapi/locationforecast/2.0/documentation?utm_source=chatgpt.com "Locationforecast"
[7]: https://api.met.no/weatherapi/nowcast/2.0/documentation?utm_source=chatgpt.com "Nowcast"
[8]: https://api.met.no/weatherapi/airqualityforecast/0.1/documentation?utm_source=chatgpt.com "Airqualityforecast"
[9]: https://docs.api.met.no/doc/locationforecast/datamodel.html?utm_source=chatgpt.com "Locationforecast data model"
[10]: https://modelcontextprotocol.io/specification/2026-07-28/server/tools "Tools"
[11]: https://modelcontextprotocol.io/specification/2026-07-28/server/resources "Resources"
[12]: https://modelcontextprotocol.io/specification/2026-07-28/server/prompts "Prompts"
[13]: https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/completion "Completion"
[14]: https://docs.api.met.no/doc/FAQ.html?utm_source=chatgpt.com "Frequently Asked Questions"
[15]: https://github.com/punkpeye/fastmcp?utm_source=chatgpt.com "punkpeye/fastmcp: A TypeScript framework for building ..."
[16]: https://modelcontextprotocol.io/specification/2026-07-28/schema "Schema Reference"
[17]: https://github.com/alexanderop/mcp-server-starter-ts?utm_source=chatgpt.com "alexanderop/mcp-server-starter-ts: A minimal TypeScript ..."
[18]: https://api.met.no/changelog?utm_source=chatgpt.com "Changelog"
[19]: https://api.met.no/doc/locationforecast/FAQ?utm_source=chatgpt.com "Locationforecast FAQ"
