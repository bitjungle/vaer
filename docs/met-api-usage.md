# MET API Usage

How VÆR uses the [MET Weather API](https://api.met.no/), what is still unused, and why. Use this when deciding what to build next.

VÆR serves two audiences:

- **People interested in the weather in general**: forecasts, warnings, air quality, marine conditions.
- **Amateur astronomers** in particular: clouds by layer, darkness, sun and moon, dew and wind for telescope nights.

*Last checked: 2026-12-31, against MET's live API through `metno-proxy`.*

---

## How access works

- `metno-proxy` forwards **every path under `/weatherapi/`** to `api.met.no` (GET and HEAD only), adds the User-Agent, rate-limits (5 requests/s, burst 10) and caches responses for 10 minutes. Any MET product below can be used without proxy changes.
- **Frost** (`frost.met.no`, observations) is a separate service with its own client ID (`FROST_CLIENT_ID`); VÆR calls it directly.
- The product catalogue in `api/apis.json` is dated 2025-11-25. It lives outside `/weatherapi/`, so the proxy cannot fetch it; download a fresh copy from api.met.no in a browser when needed.

---

## Products in use

| Product | Used by | What VÆR uses | Available but unused |
|---|---|---|---|
| **Locationforecast 2.0** (`complete`) | `weather_get_location_forecast`, `weather_assess_outdoor_activity_window`, `weather_assess_stargazing_window` | Temperature (+ p10/p90) and "feels like", wind, gusts, direction, humidity, dew point, pressure, UV index, total and low/medium/high cloud, fog, precipitation with min/max and probability, thunder probability, symbol | Wind p10/p90; 6-hour precipitation probability and min/max temperature in the 6-hourly part |
| **Nowcast 2.0** | `weather_get_nowcast` | Precipitation rate and intensity, temperature, symbol | Wind, gusts, humidity, UV index, apparent temperature |
| **Airqualityforecast 0.1** | `weather_get_air_quality` | AQI, PM2.5, PM10, NO₂, O₃ (hourly entries; the daily summary entry is skipped) | Daily summary entry |
| **Oceanforecast 2.0** | `weather_get_marine_conditions`, `weather_assess_marine_trip_risk` | Wave height and direction, water temperature, current speed and direction | Nothing |
| **MetAlerts 2.0** (`current.json`) | `weather_get_alerts`; warnings also shown in `weather_assess_outdoor_activity_window`, `weather_assess_stargazing_window` and `weather_assess_marine_trip_risk` | Event, awareness level, severity, certainty, area, validity, description, instruction, consequences, trigger level, link | Polygon geometry (not useful in text answers); `all.json`/archive for past warnings |
| **Sunrise 3.0** (`moon`) | `weather_get_sun_moon`, `weather_assess_stargazing_window` | Moonrise, moonset, phase (one call per date, paced) | `sun` endpoint (sun position is computed locally, see below); moon elevation and azimuth |
| **Frost** (separate service) | `weather_get_recent_observations` | Temperature, wind, precipitation, humidity, pressure | Other elements; history beyond 7 days |

**Why the sun is computed locally:** Sunrise 3.0 gives sunrise, sunset and solar noon/midnight, but no twilight times. Astronomers need astronomical darkness (sun 18° below the horizon), so `src/domain/astronomy.ts` computes sun position with NOAA's algorithm. Unit tests check it against Sunrise 3.0 (elevation within 0.01°, sunrise and sunset within a minute).

---

## Unused products that serve our goals

Ordered by value to the two audiences. Priorities match the [roadmap](roadmap.md).

| Product | What it offers (checked 2026-12-31) | Audience | Priority |
|---|---|---|---|
| **Geosatellite 1.4** | Satellite images, e.g. `area=europe&type=infrared` (PNG, about 1 MB). Infrared works at night, so it shows **current cloud cover** when the forecast is uncertain. | Astronomers ("is it clearing right now?") | P1 |
| **Subseasonal 1.0** | Daily values up to about 26 days ahead for the Nordic region: temperature (mean/min/max with percentiles), precipitation and its probability, frost probability. **No cloud data.** | General (long-range) | P1 |
| **Textforecast 3.0** | Meteorologists' written forecasts for land and sea areas (XML), e.g. `landoverview`, `coast_en` (English). | General | P2 |
| **Tidalwater 1.1** | Tide tables for Norwegian ports. | General (coastal, marine) | P2 |
| **Radar 2.0** | Precipitation radar images for Nordic areas. Nowcast already gives precipitation as numbers. | General | P2 |
| **Polarsatellite 1.1** | Polar-orbit satellite images (Arctic). | Astronomers in the far north | P2 |

---

## Products not relevant to our goals

Aviation and specialist products: `aviationforecast`, `tafmetar`, `sigmets`, `sigcharts`, `turbulence`, `routeforecast`, `nlaroutes`, `spotwind`, `isobaricgrib`, `volcanicashforecast`, `offshoremaps`, `gribfiles`, `metgm`, `metgc`, `soundprofile`, `icemap`, `subjectiveforecast`. THREDDS (`thredds.met.no`) is a dataset archive, outside the scope of an MCP server.

Earlier docs listed `extremesforecast`, `lightning`, `probabilityforecast` and `verticalprofile`. These return 404 and are not in MET's catalogue.

---

## Beyond MET: computed astronomy

The optional `vaer-sky` service adds what MET doesn't offer, computed locally rather than fetched: positions of planets, the Moon and Messier objects (Skyfield with the JPL DE440s ephemeris), astronomical events, and star charts (Starplot with the OpenNGC and Big Sky catalogs). These are calculations from public ephemerides and catalogs, not live outside data, so they fit the MET focus; MET's own Sunrise API is the same kind of computation. The sky tools always combine them with MET's cloud forecast where it reaches.

---

## What MET does not provide

Gaps that matter to amateur astronomers. Filling them would need sources other than MET, which is a project decision, not a technical one:

- **Seeing** (atmospheric turbulence) and **astronomical transparency**
- **Light pollution** (sky brightness at a site)
- **Aurora** activity (Kp index, auroral oval)
- **Cloud cover probabilities**: Locationforecast has a single deterministic cloud forecast with no percentiles

`weather_assess_stargazing_window` states the first point in its `notes`, so answers don't overstate what the ratings cover.
