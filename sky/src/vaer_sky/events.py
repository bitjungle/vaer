"""
Astronomical events in a date range, for planning: new and full moons,
lunar eclipses, oppositions of the outer planets, greatest elongations of
Mercury and Venus, and peaks of the major meteor showers. Each event says
whether it is observable from the given place (altitude, darkness, moon).
"""

from datetime import datetime

import numpy as np
from skyfield import almanac, eclipselib
from skyfield.api import Star, wgs84
from skyfield.framelib import ecliptic_J2000_frame
from skyfield.searchlib import find_maxima

from .ephemeris import PLANETS, earth, ephemeris, timescale

# Major meteor showers. Peak solar longitude (J2000), typical ZHR and radiant
# (RA, Dec in degrees) after the International Meteor Organization (IMO)
# meteor shower calendar. Approximate: peaks can shift by hours to a day,
# and activity varies from year to year.
METEOR_SHOWERS = [
    {"name": "Quadrantids", "solar_longitude": 283.15, "zhr": 80, "radiant": (230, 49)},
    {"name": "Lyrids", "solar_longitude": 32.32, "zhr": 18, "radiant": (271, 34)},
    {"name": "eta Aquariids", "solar_longitude": 45.5, "zhr": 50, "radiant": (338, -1)},
    {"name": "Perseids", "solar_longitude": 140.0, "zhr": 100, "radiant": (48, 58)},
    {"name": "Orionids", "solar_longitude": 208.0, "zhr": 20, "radiant": (95, 16)},
    {"name": "Leonids", "solar_longitude": 235.27, "zhr": 15, "radiant": (152, 22)},
    {"name": "Geminids", "solar_longitude": 262.2, "zhr": 150, "radiant": (112, 33)},
    {"name": "Ursids", "solar_longitude": 270.7, "zhr": 10, "radiant": (217, 75)},
]

OUTER_PLANETS = ["Mars", "Jupiter", "Saturn", "Uranus", "Neptune"]
INNER_PLANETS = ["Mercury", "Venus"]


def _iso(t) -> str:
    return t.utc_datetime().replace(microsecond=0).isoformat().replace("+00:00", "Z")


class _Site:
    """Observing conditions at a place: altitudes, darkness, moonlight."""

    def __init__(self, lat: float, lon: float):
        self.eph = ephemeris()
        self.observer = earth() + wgs84.latlon(lat, lon)

    def altitude(self, target, t) -> float:
        alt, _az, _d = self.observer.at(t).observe(target).apparent().altaz()
        return round(float(alt.degrees), 1)

    def sun_altitude(self, t) -> float:
        return self.altitude(self.eph["sun"], t)

    def moon_illumination(self, t) -> int:
        return round(float(almanac.fraction_illuminated(self.eph, "moon", t)) * 100)

    def best_night_altitude(self, target, t_center, sun_limit: float = -12) -> tuple[float, str | None]:
        """
        Highest altitude of a target while the sun is below sun_limit
        (default -12°, nautical darkness) within 12 hours of t_center.
        None if it never gets that dark (Nordic summer nights).
        """
        ts = timescale()
        base = t_center.tt
        best_alt, best_time = -90.0, None
        for minutes in range(-720, 721, 20):
            t = ts.tt_jd(base + minutes / 1440)
            if self.sun_altitude(t) > sun_limit:
                continue
            alt = self.altitude(target, t)
            if alt > best_alt:
                best_alt, best_time = alt, _iso(t)
        return (round(best_alt, 1), best_time) if best_time else (None, None)


def _moon_phase_events(t0, t1):
    eph = ephemeris()
    times, phases = almanac.find_discrete(t0, t1, almanac.moon_phases(eph))
    names = {0: ("new_moon", "New moon"), 2: ("full_moon", "Full moon")}
    return [
        {"type": names[p][0], "time": _iso(t), "title": names[p][1], "details": {}}
        for t, p in zip(times, phases)
        if p in names
    ]


def _lunar_eclipses(site: _Site, t0, t1):
    times, kinds, _details = eclipselib.lunar_eclipses(t0, t1, ephemeris())
    events = []
    for t, kind in zip(times, kinds):
        name = eclipselib.LUNAR_ECLIPSES[kind]
        moon_alt = site.altitude(site.eph["moon"], t)
        events.append({
            "type": "lunar_eclipse",
            "time": _iso(t),
            "title": f"{name} lunar eclipse",
            "details": {"kind": name.lower(), "moon_altitude_at_maximum": moon_alt},
            "visible_from_location": moon_alt > 0,
        })
    return events


def _oppositions(site: _Site, t0, t1):
    eph = ephemeris()
    events = []
    for name in OUTER_PLANETS:
        body = eph[PLANETS[name]]
        times, kinds = almanac.find_discrete(t0, t1, almanac.oppositions_conjunctions(eph, body))
        for t, kind in zip(times, kinds):
            if kind != 1:  # 1 = opposition; conjunctions are not observable
                continue
            best_alt, best_time = site.best_night_altitude(body, t)
            events.append({
                "type": "opposition",
                "time": _iso(t),
                "title": f"{name} at opposition (closest and brightest, visible all night)",
                "details": {
                    "planet": name,
                    "max_altitude_in_darkness": best_alt,
                    "max_altitude_time": best_time,
                },
                "visible_from_location": best_alt is not None and best_alt > 10,
            })
    return events


def _elongations(site: _Site, t0, t1):
    eph = ephemeris()
    e, sun = earth(), eph["sun"]
    events = []
    for name in INNER_PLANETS:
        body = eph[PLANETS[name]]

        def elongation(t):
            observed = e.at(t)
            return observed.observe(body).separation_from(observed.observe(sun)).degrees

        elongation.step_days = 5
        times, values = find_maxima(t0, t1, elongation)
        for t, value in zip(times, values):
            observed = e.at(t)
            _lat, planet_lon, _d = observed.observe(body).apparent().frame_latlon(ecliptic_J2000_frame)
            _lat, sun_lon, _d = observed.observe(sun).apparent().frame_latlon(ecliptic_J2000_frame)
            evening = ((planet_lon.degrees - sun_lon.degrees) % 360) < 180
            # Mercury and Venus are seen in twilight: highest altitude once
            # the sun is below -6° (end of civil twilight)
            best_alt, best_time = site.best_night_altitude(body, t, sun_limit=-6)
            events.append({
                "type": "greatest_elongation",
                "time": _iso(t),
                "title": f"{name} at greatest {'eastern' if evening else 'western'} elongation "
                f"({'evening' if evening else 'morning'} sky)",
                "details": {
                    "planet": name,
                    "elongation_degrees": round(float(value), 1),
                    "sky": "evening" if evening else "morning",
                    "max_altitude_in_darkness": best_alt,
                },
                # At Nordic latitudes these are often too low to see
                "visible_from_location": best_alt is not None and best_alt > 5,
            })
    return events


def _meteor_showers(site: _Site, t0, t1):
    ts = timescale()
    e, sun = earth(), site.eph["sun"]
    days = np.arange(t0.tt, t1.tt + 1, 1.0)
    t_days = ts.tt_jd(days)
    _lat, lon, _d = e.at(t_days).observe(sun).apparent().frame_latlon(ecliptic_J2000_frame)
    longitudes = np.unwrap(np.radians(lon.degrees))

    events = []
    for shower in METEOR_SHOWERS:
        target = np.radians(shower["solar_longitude"])
        # Every crossing of the target longitude within the range
        k_values = np.arange(np.floor((longitudes[0] - target) / (2 * np.pi)),
                             np.ceil((longitudes[-1] - target) / (2 * np.pi)) + 1)
        for k in k_values:
            goal = target + k * 2 * np.pi
            if not (longitudes[0] <= goal <= longitudes[-1]):
                continue
            jd = float(np.interp(goal, longitudes, days))
            t = ts.tt_jd(jd)
            ra, dec = shower["radiant"]
            radiant = Star(ra_hours=ra / 15, dec_degrees=dec)
            best_alt, best_time = site.best_night_altitude(radiant, t)
            events.append({
                "type": "meteor_shower",
                "time": _iso(t),
                "title": f"{shower['name']} meteor shower peak (approximate)",
                "details": {
                    "shower": shower["name"],
                    "zhr": shower["zhr"],
                    "radiant_max_altitude_in_darkness": best_alt,
                    "radiant_max_altitude_time": best_time,
                    "moon_illumination": site.moon_illumination(t),
                },
                "visible_from_location": best_alt is not None and best_alt > 20,
            })
    return events


def find_events(lat: float, lon: float, start: datetime, end: datetime) -> list[dict]:
    ts = timescale()
    t0, t1 = ts.from_datetime(start), ts.from_datetime(end)
    site = _Site(lat, lon)
    events = (
        _moon_phase_events(t0, t1)
        + _lunar_eclipses(site, t0, t1)
        + _oppositions(site, t0, t1)
        + _elongations(site, t0, t1)
        + _meteor_showers(site, t0, t1)
    )
    return sorted(events, key=lambda ev: ev["time"])
