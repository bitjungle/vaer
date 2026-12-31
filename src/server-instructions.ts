/**
 * Server instructions sent to MCP clients at initialization.
 * They tell the model what VÆR is for and where its data is good, so it
 * picks the right tools and doesn't overstate coverage.
 */

export const SERVER_INSTRUCTIONS = `VÆR provides weather data from MET Norway (the Norwegian Meteorological Institute), with Norwegian place names from Kartverket. It is built for Norway and the Nordic region, for people interested in the weather in general and for amateur astronomers in particular.

Coverage:
- Norway only: places_resolve_name (Norwegian place names), weather_get_air_quality, weather_get_alerts (also Norwegian sea areas and Svalbard), weather_get_marine_conditions and weather_assess_marine_trip_risk (coastal Norway: Oslo Fjord and Western Norway).
- Nordic region: weather_get_nowcast.
- Worldwide, best quality in the Nordic region: weather_get_location_forecast and the assessments built on it (weather_assess_outdoor_activity_window, weather_assess_stargazing_window). Outside the Nordic region MET uses a coarser global model; responses then include a note saying so.
- Worldwide, same accuracy everywhere: weather_get_sun_moon (sun computed, moon from MET), and the sky_* astronomy tools when offered (sky_get_visible_objects, sky_get_chart, sky_get_events; computed with Skyfield and Starplot, cloud data from MET).
Tools outside their area return OUT_OF_COVERAGE.

How to use:
- For a Norwegian place name, call places_resolve_name first, then pass its coordinates. For places outside Norway, use coordinates you know.
- For stargazing questions, use weather_assess_stargazing_window within the forecast range (about 10 days): it rates each dark hour and, with the astronomy service, lists targets for the best window. Use weather_get_sun_moon to plan further ahead (new moon, darkness).
- "What can I see tonight?": sky_get_visible_objects. A picture of the sky or a view through a telescope: sky_get_chart (the image is in the result; show it). Eclipses, oppositions, meteor showers and new moons: sky_get_events.
- Nordic conditions: in summer there is little or no darkness (white nights; midnight sun in the north), and planets and the summer Milky Way stay low. The tools say when a night has no astronomical darkness; mention it.
- Check weather_get_alerts for official warnings; the assessments include warnings for their period.
- All times are UTC; convert to local time (Norway: UTC+1, summer UTC+2) when answering.
- Credit MET Norway as the data source.`;
