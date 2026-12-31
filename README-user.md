# VÆR – User Guide

VÆR gives your AI assistant (for example Claude Desktop) live weather data from **MET Norway**, the Norwegian Meteorological Institute, and Norwegian place names from Kartverket. It is made for **Norway and the Nordic countries**, for anyone interested in the weather, and especially for **amateur astronomers** deciding whether tonight is worth taking the telescope out.

You don't call VÆR directly. You ask your assistant in plain language, in English or Norwegian, and it uses VÆR's tools to answer with real data and credit MET Norway.

> Setting up the connection is a one-time job, usually done by whoever runs the VÆR server. See [Client configuration](examples/client-configs/README.md). After changes to the server, start a new chat so the assistant sees the latest tools.

---

## What you can ask

The examples below show typical questions. The tool names in brackets are what the assistant uses behind the scenes; you never need to mention them.

### Everyday weather

- "What's the weather in Bergen tomorrow?" (`weather_get_location_forecast`)
- "Hvordan blir været i Tromsø i helgen?"
- "Will it rain in Oslo in the next two hours?" (`weather_get_nowcast`, in 5-minute steps)
- "How cold will it feel in Trondheim tonight, with the wind?" ("feels like" temperature)
- "What's the chance of thunder in Kristiansand this afternoon?"
- "Is the UV index high in Lillehammer today?"
- "What was the temperature at Blindern this morning?" (`weather_get_recent_observations`, measured values, if the server has Frost access)

### Warnings and safety

- "Are there any weather warnings for Skien?" (`weather_get_alerts`, MET's official yellow, orange and red warnings)
- "Er det farevarsel for Svolvær i morgen?"
- "Is it safe to drive to Rjukan tonight?" (warnings plus forecast)

### Air quality

- "How is the air quality in Oslo right now?" (`weather_get_air_quality`)
- "Should I go for a run in Bergen today, considering the air?"

### Outdoor plans

- "When is the best time for a hike near Tromsø this week?" (`weather_assess_outdoor_activity_window`)
- "Is Saturday morning good for a bike ride from Drammen?"
- "Is the weather OK for the kids' playground in Stavanger after school?"

### On the water

- "What are the sea conditions in the Oslo Fjord for a kayak tomorrow?" (`weather_get_marine_conditions`)
- "Is it safe to take a small sailboat from Drøbak to Horten this afternoon?" (`weather_assess_marine_trip_risk`, including gale warnings)

Marine data covers the Oslo Fjord and Western Norway.

### Amateur astronomy

**Tonight**

- "Is it worth taking the telescope out tonight near Skien?" (`weather_assess_stargazing_window`: each dark hour rated from clouds, high cloud, fog, moonlight, darkness and wind, plus what to look at in the best window)
- "When is the next clear, dark night in Hamar for photographing galaxies?"
- "Kan jeg se Jupiter fra Tromsø i kveld?" (target "planets and Moon": twilight and moonlight are fine)
- "Will there be dew on my telescope tonight?" (dew and frost risk per hour)

**What's up**

- "What can I see in the sky tonight from Lillehammer?" (`sky_get_visible_objects`: planets and Messier objects ranked, with altitude, direction and best time, plus MET's cloud forecast)
- "Which galaxies are well placed after midnight from Bodø?"
- "What's visible from Oslo on 20 June at midnight?" (white night: VÆR says there's no real darkness and limits the list to bright objects)

**Charts**

- "Show me the southern sky over Skien at 22:00 tonight." (`sky_get_chart`, horizon chart as an image)
- "Show me the whole sky overhead in Tromsø tonight." (zenith chart)
- "What does M42 look like in my 200 mm Dobsonian with a 25 mm eyepiece?" (view through the telescope)
- "Show Jupiter through 10x50 binoculars." (binoculars: give magnification and the field of view printed on them, e.g. 6.5°)

**Planning ahead**

- "When is the next new moon, and how many dark hours will it give in Trondheim?" (`weather_get_sun_moon`, any date)
- "When does it get properly dark again in Oslo after the summer?" (astronomical darkness per night)
- "Are there any eclipses, planet oppositions or meteor showers I can see from Bergen this year?" (`sky_get_events`, only events observable from the place)
- "Is the weather looking good for the Geminids from Skien?" (events in the next days include MET's cloud forecast)
- "When are sunrise and sunset in Kirkenes during the polar night?"

### Places

- "Where is Drøbak?" (`places_resolve_name`)
- "What's the weather in Guovdageaidnu?" (Sámi and Kven names work too: this finds Kautokeino)

---

## Good to know

- **Name the place.** Norwegian place names (cities, towns, villages, farms and city districts) are resolved locally. Mountains, lakes and regions such as Lofoten aren't in the register: name a nearby town, or give coordinates for a hilltop observing site. For Sweden, Finland or Denmark, give a well-known city or coordinates; the forecast covers them well, but place-name search is Norway only.
- **Times.** VÆR works in UTC; the assistant converts to Norwegian time (UTC+1, summer UTC+2).
- **Nordic summer nights.** From about May to July there is little or no darkness in Norway, and none under the midnight sun in the north. VÆR says so and adapts its suggestions.
- **How far ahead.** The weather forecast reaches about 10 days (hourly for the first 2–3 days). Sun, moon and sky events work for any date.
- **Coverage.** Air quality, warnings and place names: Norway. Nowcast: the Nordic region. Marine: Oslo Fjord and Western Norway. Forecasts work worldwide but are best in the Nordic region; elsewhere VÆR notes that the data is coarser.

## What VÆR can't tell you

- **Seeing and transparency** (atmospheric steadiness), **light pollution** and **aurora forecasts**: MET doesn't provide them.
- **Satellite passes** (e.g. the ISS): not included.
- Cloud forecasts are for a point, not by direction: VÆR can't say "clear to the south, cloudy to the west". Thin high cloud and clearing gaps are hard to forecast more than a day or two ahead.

## Data and credit

- Weather, warnings, air quality, marine and moon data: **MET Norway** ([api.met.no](https://api.met.no), [licence](https://api.met.no/doc/License)).
- Place names: **Kartverket** (Stedsnavn, CC BY 4.0).
- Sky positions, events and charts: computed with **Skyfield** (JPL DE440s ephemeris) and **Starplot** (OpenNGC and Big Sky catalogs).

Questions or ideas: [github.com/bitjungle/vaer](https://github.com/bitjungle/vaer).
