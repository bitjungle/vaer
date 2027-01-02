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

## Current State (2027-01-01)

- **14 tools:** location forecast, nowcast, air quality, recent observations, marine conditions, weather warnings, sun and moon, outdoor activity assessment, stargazing assessment, marine trip risk, Norwegian place name resolution, and the sky tools (visible objects, sky chart, astronomical events)
- **MET products:** Locationforecast 2.0 (`complete`), Nowcast 2.0, Airqualityforecast 0.1, Oceanforecast 2.0, MetAlerts 2.0, Sunrise 3.0 (moon), Frost
- **Places:** 31,839 Norwegian places with Sámi, Kven and historical names as alternatives
- **Astronomy:** `vaer-sky` service (Skyfield, Starplot) on the internal Docker network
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
| Docs: focus on MET data for weather and amateur astronomy; MET API usage audit | #7 |
| `weather_get_alerts` (MetAlerts 2.0); warnings in the outdoor and stargazing assessments | #8 |
| `weather_get_sun_moon`: sun, twilight, darkness and moon for any date, up to 31 days | #9 |
| Location forecast: precipitation and thunder probability, UV, "feels like", pressure; thunder risk in the outdoor assessment | #9 |
| MET warnings in the marine trip assessment (orange/red raise the trip risk) | #9 |
| Geographic focus made explicit: server instructions, coverage in tool descriptions, note outside the Nordic region | #9 |
| MCP spec 2026-07-28 via SDK v2 (2025 clients still served); Host/Origin validation; tool titles, annotations and output schemas; fixed Nowcast (MET retired `compact`) | #13 |
| User guide `README-user.md` with example questions | #12 |
| Astronomy service `vaer-sky` (Skyfield, Starplot): `sky_get_visible_objects`, `sky_get_chart`, `sky_get_events`; moon altitude and targets in the stargazing assessment | #11 |
| Sky charts on x86: planets drawn as markers in all chart kinds; visible planet labels; `vaer` healthcheck over IPv4 | #14, #15 |
| Parallel sky tool calls: Starplot use serialized, Messier catalog cached | #16 |

---

## P0: Next Up

Item numbers are stable IDs, so new items get the next free number whatever their priority.

### 13. Weather Type in Summaries

The text summaries of `weather_get_location_forecast` and `weather_get_nowcast` give temperature and wind but not the weather type, which is only in the raw `symbol_code` (e.g. `lightrainshowers_day`). Summarize it in words, for example "partly cloudy, rain showers 14–17".

- Source: `legend.csv` from [metno/weathericons](https://github.com/metno/weathericons/tree/main/weather) (MIT), with names in English, Bokmål and Nynorsk for every symbol code; choose by the existing `language` input
- Optionally add `symbol_name` next to `symbol_code` in the output
- Adds a few tokens per call and helps every client, including text-only ones
- Mind MET's misspelled codes `lightssleetshowersandthunder` and `lightssnowshowersandthunder`; they are correct as codes and must not be "fixed"

The strongest candidates to promote from P1 are current cloud cover from satellite (4) and astronomy workflow polish (5).

---

## P1: Later

### 4. Current Cloud Cover from Satellite (Geosatellite 1.4)

Infrared satellite images show cloud cover at night, which helps when the forecast is uncertain ("is it clearing right now?"). Return the image as MCP image content. Consider image size (about 1 MB PNG for Europe) and which areas suit Norway.

### 5. Astronomy Workflow Polish

- MCP prompt `plan_stargazing_night`, like `plan_outdoor_event`
- Telescope profile (stored equipment) instead of passing focal lengths per chart
- Close approaches (Moon–planet, planet–planet conjunctions) in `sky_get_events`
- Smaller `vaer-sky` image (about 1.6 GB today, mostly Starplot's dependencies)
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

MET does not forecast seeing, transparency, light pollution or aurora activity, and satellite passes (ISS) need TLE data from CelesTrak. Skyfield can already compute satellite passes. Adding any of these means live non-MET sources, licences and attribution, which changes the project's "quality data from MET" focus. Decide before building.

### 14. Forecast View with Weather Icons (MCP Apps)

An hour-by-hour forecast view with MET's weather icons, drawn in the chat window by clients that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (Claude, ChatGPT, VS Code, Goose). The forecast tool points to a `ui://` HTML resource; other clients keep the text answer.

- **No model tokens:** the view is shown to the user only; the model gets the same text and structured data as today
- **Value:** easier to read at a glance, but no information beyond `symbol_code`; lower value for the astronomy audience than the sky charts
- **Check first:** that MCP Apps views render in Claude Desktop through `mcp-remote` (how vaer is reached from the home network)
- **Icons:** SVG from [metno/weathericons](https://github.com/metno/weathericons/tree/main/weather) (MIT, © Yr; bundle with the licence notice), with day, night and polar twilight variants. Embed each as a separate image: the SVGs reuse internal IDs such as `cloud` and `sun`
- **Warning icons**, if added: [nrkno/yr-warning-icons](https://github.com/nrkno/yr-warning-icons) (CC BY 4.0), which requires crediting Yr/NRK in the view
- Library: `@modelcontextprotocol/ext-apps` (built for SDK v2)

**Decided against:** sending weather icons to the model as image content. An icon carries the same information as `symbol_code` at about ten times the tokens (a 200×200 PNG is about 50 tokens, the code about 5), so every forecast call would cost about 1,200 more tokens for a 24-hour window. Images are worth their tokens only when they carry information the text does not, as the sky charts do.

### 12. Other

- Historical weather (Frost) beyond 7 days, aggregated server-side
- Debug tool returning raw MET responses (developer use)
- Standalone places MCP server, if non-weather demand appears

---

## Known Limitations

- **Local development on Node 26:** `better-sqlite3` doesn't build, so place integration tests are skipped locally. Docker images use Node 24 and work.
- **Frost** requires a client ID; `weather_get_recent_observations` is disabled without it.
- **Proxy cache** is a fixed 10 minutes for all products.
- **No authentication** on the HTTP transport: trusted networks only (see P1 #9).
- **Concurrent heavy requests** can hit the proxy's rate limit (5 requests/s, burst 10); tools then return `RATE_LIMITED` (retryable).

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
