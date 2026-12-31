# VÆR Roadmap

## Vision

VÆR provides **quality data from MET Norway** through MCP, so AI assistants can give grounded, attributed weather answers. It serves two audiences:

1. **People interested in the weather in general**: forecasts, warnings, air quality, marine conditions, for any place in Norway by name.
2. **Amateur astronomers** in particular: whether a night is worth taking the telescope out, with clouds by layer, darkness, sun and moon, dew and wind.

Priorities below follow from that, and from what MET actually offers. See [MET API Usage](met-api-usage.md) for which MET products and fields are used, unused or unavailable.

**Priority levels**

- **P0**: next up; clear value to one or both audiences, moderate effort
- **P1**: useful, more effort or narrower audience
- **P2**: nice to have, or needs a decision first

---

## Current State (2026-12-31)

- **9 tools:** location forecast, nowcast, air quality, recent observations, marine conditions, outdoor activity assessment, stargazing assessment, marine trip risk, Norwegian place name resolution
- **MET products:** Locationforecast 2.0 (`complete`), Nowcast 2.0, Airqualityforecast 0.1, Oceanforecast 2.0, Sunrise 3.0 (moon), Frost
- **Places:** 31,839 Norwegian places with Sámi, Kven and historical names as alternatives
- Stdio and Streamable HTTP transports; deployed with Docker Compose

### Done since v1

| Change | PR |
|---|---|
| Real MET User-Agent in `docker-compose.yml` (placeholder caused 403s) | #1 |
| CI on GitHub-hosted runners; no self-hosted runners for this public repo | #2 |
| Places ETL: multipoint places (Oslo, Skien and 44 other cities were missing) and alternative names | #3 |
| Absolute time windows (`from`/`to`) respected by all tools; shared `resolveTimeWindow` | #4 |
| Location forecast: cloud layers, fog, dew point, gusts; `includeProbabilistic` fixed | #5 |
| `weather_assess_stargazing_window`: darkness, sun and moon, clouds, dew and wind per dark hour | #6 |

---

## P0: Next Up

### 1. Weather Warnings (MetAlerts 2.0)

**Why:** Official warnings are the most important safety information MET publishes, and no current tool can answer "is there a warning for Skien tomorrow?". Also relevant for observing trips to exposed sites.

**Scope**

- New tool `weather_get_alerts`: active and upcoming warnings for a position, with event, severity, awareness level and colour, validity period, description, instruction and consequences
- Show active warnings in `weather_assess_outdoor_activity_window` and `weather_assess_stargazing_window`

**Notes**

- MET offers **JSON** (`/weatherapi/metalerts/2.0/current.json?lat=…&lon=…`), so no CAP-XML parsing is needed
- The proxy caches for 10 minutes; acceptable for warnings, but decide consciously

### 2. Sun and Moon for Any Date (Sunrise 3.0)

**Why:** The stargazing tool only covers the forecast range (about 10 days). Astronomers plan dark-sky trips weeks ahead around the new moon, and everyone asks about daylight.

**Scope**

- New tool, e.g. `weather_get_sun_moon`: for a place and a date range, per day: sunrise, sunset, civil/nautical/astronomical twilight, moonrise, moonset, phase and illumination; plus next new and full moon
- Reuse `src/domain/astronomy.ts` (sun) and Sunrise 3.0 `moon`

**Open question:** one MET call per date limits long ranges (proxy: 5 requests/s, burst 10). Cap the range (e.g. 31 days), or compute the moon locally for long ranges and use MET for near dates.

### 3. More Forecast Fields for General Users

**Why:** VÆR already fetches these from Locationforecast `complete`, but drops them.

**Scope**

- Add `probability_of_precipitation`, `probability_of_thunder`, `precipitation_amount_min/max`, `ultraviolet_index_clear_sky`, `apparent_air_temperature` ("feels like"), `air_pressure_at_sea_level` to `weather_get_location_forecast`
- Use precipitation and thunder probability in `weather_assess_outdoor_activity_window`
- Small change; same pattern as PR #5

---

## P1: Later

### 4. Current Cloud Cover from Satellite (Geosatellite 1.4)

Infrared satellite images show cloud cover at night, which helps when the forecast is uncertain ("is it clearing right now?"). Return the image as MCP image content. Consider image size (about 1 MB PNG for Europe) and which areas suit Norway.

### 5. Astronomy Workflow Polish

- MCP prompt `plan_stargazing_night`, like `plan_outdoor_event`
- Add darkness to `weather_assess_outdoor_activity_window` (flag activities after dark)
- Optional local time zone in assessment summaries (all times are UTC today)

### 6. Nowcast Fields

Pass on wind, gusts, humidity, UV index and apparent temperature, which Nowcast 2.0 already provides.

### 7. Long-Range Outlook (Subseasonal 1.0)

Daily temperature, precipitation probability and frost probability up to about 26 days ahead (Nordic region). Has no cloud data, so it serves general users more than astronomers.

### 8. Places Improvements

- **Autocomplete** (MCP completion utilities) for place names, activity and vessel types
- **Filtering:** preferred place classes, municipality or county, to disambiguate names like "Vik"
- **Ranking:** a place whose *alternative* name matches exactly (e.g. "Romsa" for Tromsø) ranks below a farm whose primary name matches

### 9. HTTP Transport Hardening

API key authentication (`VAER_AUTH_MODE=api-key`) and configurable CORS, for deployments beyond a home network. Today the HTTP transport has no authentication.

---

## P2: Ideas and Decisions

### 10. More MET Products

- **Textforecast 3.0:** meteorologists' written forecasts for land and sea areas (XML; English available for coast)
- **Tidalwater 1.1:** tide tables for Norwegian ports
- **Radar 2.0** and **Polarsatellite 1.1:** images; lower value for text answers

### 11. Astronomy Data Beyond MET (needs a decision)

MET does not forecast seeing, transparency, light pollution or aurora activity. Adding them means non-MET sources, licences and attribution, which changes the project's "quality data from MET" focus. Decide before building.

### 12. Other

- Historical weather (Frost) beyond 7 days, aggregated server-side
- Debug tool returning raw MET responses (developer use)
- Standalone places MCP server, if non-weather demand appears

---

## Known Limitations

- **Local development on Node 26:** `better-sqlite3` doesn't build, so place integration tests are skipped locally. Docker images use Node 24 and work.
- **Frost** requires a client ID; `weather_get_recent_observations` is disabled without it.
- **Proxy cache** is a fixed 10 minutes for all products.

---

## Contributing

1. Bug fixes are always welcome
2. Then P0, documentation, performance, P1, and P2 (discuss first)
3. Follow the project principles (DRY, KISS, SoC, readability), test through the MCP protocol, update docs
4. Use a branch and a pull request; CI runs on GitHub-hosted runners

**Versioning:** semantic versioning. New tools and optional fields are minor changes; renamed or removed tools and breaking schema changes are major.

---

## References

- [MET API Usage](met-api-usage.md): products and fields in use, unused and unavailable
- [Design](design.md) and [History](history.md)
- MET Weather API: https://api.met.no/
- MCP specification: https://modelcontextprotocol.io/
