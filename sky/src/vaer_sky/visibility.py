"""
What is visible from a place during a time window: planets, the Moon and
Messier objects, ranked for observing. Also the Moon's altitude at given
times (for rating moonlight in stargazing assessments).
"""

from dataclasses import dataclass, asdict
from datetime import datetime, timedelta
from functools import lru_cache

import numpy as np
from skyfield import almanac
from skyfield.api import Star, wgs84
from skyfield.magnitudelib import planetary_magnitude
from starplot import DSO, _

from .ephemeris import PLANETS, earth, ephemeris, timescale
from .starplot_lock import one_at_a_time

# OpenNGC object types, as used by Starplot's catalog
DSO_TYPES: dict[str, str] = {
    "**": "double star",
    "*Ass": "asterism",
    "Cl+N": "cluster with nebula",
    "G": "galaxy",
    "GCl": "globular cluster",
    "HII": "HII region",
    "Neb": "nebula",
    "OCl": "open cluster",
    "PN": "planetary nebula",
    "RfN": "reflection nebula",
    "SNR": "supernova remnant",
    "Other": "other",
}

COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]


def compass(azimuth_degrees: float) -> str:
    return COMPASS[int((azimuth_degrees % 360 + 22.5) // 45) % 8]


def _observer(lat: float, lon: float):
    return earth() + wgs84.latlon(lat, lon)


def _times(start: datetime, end: datetime, step_minutes: int):
    ts = timescale()
    steps = max(1, int((end - start).total_seconds() // (step_minutes * 60)))
    return [ts.from_datetime(start + timedelta(minutes=step_minutes * i)) for i in range(steps + 1)]


def moon_positions(lat: float, lon: float, times: list[datetime]) -> list[dict]:
    """Moon altitude, azimuth and illuminated fraction at each time."""
    ts = timescale()
    eph = ephemeris()
    observer = _observer(lat, lon)
    t = ts.from_datetimes(times)
    alt, az, _distance = observer.at(t).observe(eph["moon"]).apparent().altaz()
    illumination = almanac.fraction_illuminated(eph, "moon", t)
    return [
        {
            "time": times[i].isoformat().replace("+00:00", "Z"),
            "altitude": round(float(alt.degrees[i]), 1),
            "azimuth": round(float(az.degrees[i]), 1),
            "illumination": round(float(illumination[i]) * 100),
        }
        for i in range(len(times))
    ]


@dataclass
class VisibleObject:
    id: str
    name: str
    kind: str  # planet | moon | deep_sky
    type: str
    magnitude: float | None
    max_altitude: float
    max_altitude_time: str
    direction_at_max: str
    above_min_from: str
    above_min_to: str
    moon_separation: float | None
    constellation: str | None = None
    common_name: str | None = None


@lru_cache(maxsize=1)
@one_at_a_time
def _messier_catalog() -> tuple:
    """Messier objects without duplicates. The catalog is static, so it is read once."""
    return tuple(d for d in DSO.find(where=[_.m.notnull()]) if d.type != "Dup")


def _track(observer, target, times):
    """Altitude/azimuth of one target at each time, as arrays."""
    alts, azs = [], []
    for t in times:
        alt, az, _d = observer.at(t).observe(target).apparent().altaz()
        alts.append(alt.degrees)
        azs.append(az.degrees)
    return np.array(alts), np.array(azs)


def _summarize(name_fields: dict, alts, azs, times, min_altitude, moon_track) -> VisibleObject | None:
    above = np.where(alts >= min_altitude)[0]
    if len(above) == 0:
        return None
    best = int(np.argmax(alts))
    iso = lambda t: t.utc_datetime().isoformat().replace("+00:00", "Z")
    return VisibleObject(
        **name_fields,
        max_altitude=round(float(alts[best]), 1),
        max_altitude_time=iso(times[best]),
        direction_at_max=compass(float(azs[best])),
        above_min_from=iso(times[int(above[0])]),
        above_min_to=iso(times[int(above[-1])]),
        moon_separation=moon_track(best),
    )


def visible_objects(
    lat: float,
    lon: float,
    start: datetime,
    end: datetime,
    min_altitude: float = 25,
    max_magnitude: float = 9,
    limit: int = 20,
    step_minutes: int = 15,
) -> list[dict]:
    """
    Planets, the Moon and Messier objects that reach min_altitude during the
    window, ranked: planets and the Moon first (brightest first), then
    deep-sky objects by magnitude.
    """
    eph = ephemeris()
    observer = _observer(lat, lon)
    times = _times(start, end, step_minutes)
    moon = eph["moon"]

    moon_apparent = [observer.at(t).observe(moon).apparent() for t in times]

    def moon_separation_for(target):
        def at(index: int) -> float:
            target_apparent = observer.at(times[index]).observe(target).apparent()
            return round(float(target_apparent.separation_from(moon_apparent[index]).degrees), 1)

        return at

    results: list[VisibleObject] = []

    # Planets
    for name, key in PLANETS.items():
        body = eph[key]
        alts, azs = _track(observer, body, times)
        middle = times[len(times) // 2]
        try:
            magnitude = round(float(planetary_magnitude(earth().at(middle).observe(body))), 1)
        except ValueError:
            magnitude = None
        item = _summarize(
            {"id": name.lower(), "name": name, "kind": "planet", "type": "planet", "magnitude": magnitude},
            alts, azs, times, min_altitude, moon_separation_for(body),
        )
        if item:
            results.append(item)

    # The Moon itself
    alts, azs = _track(observer, moon, times)
    item = _summarize(
        {"id": "moon", "name": "Moon", "kind": "moon", "type": "moon", "magnitude": None},
        alts, azs, times, min_altitude, lambda _i: None,
    )
    if item:
        results.append(item)

    # Messier objects, vectorized over the catalog for each time step
    catalog = [d for d in _messier_catalog() if d.magnitude is None or d.magnitude <= max_magnitude]
    if catalog:
        stars = Star(
            ra_hours=np.array([d.ra / 15 for d in catalog]),
            dec_degrees=np.array([d.dec for d in catalog]),
        )
        alts = np.zeros((len(times), len(catalog)))
        azs = np.zeros_like(alts)
        seps = np.zeros_like(alts)
        for i, t in enumerate(times):
            apparent = observer.at(t).observe(stars).apparent()
            alt, az, _d = apparent.altaz()
            alts[i], azs[i] = alt.degrees, az.degrees
            seps[i] = apparent.separation_from(moon_apparent[i]).degrees
        for j, d in enumerate(catalog):
            item = _summarize(
                {
                    "id": f"M{d.m}",
                    "name": f"M{d.m}",
                    "kind": "deep_sky",
                    "type": DSO_TYPES.get(d.type, d.type),
                    "magnitude": d.magnitude,
                    "constellation": d.constellation_id,
                    "common_name": d.common_names[0] if d.common_names else None,
                },
                alts[:, j], azs[:, j], times, min_altitude,
                lambda index, j=j: round(float(seps[index, j]), 1),
            )
            if item:
                results.append(item)

    solar_system = [r for r in results if r.kind != "deep_sky"]
    deep_sky = [r for r in results if r.kind == "deep_sky"]
    solar_system.sort(key=lambda r: (r.magnitude is None, r.magnitude if r.magnitude is not None else 0))
    deep_sky.sort(key=lambda r: (r.magnitude is None, r.magnitude if r.magnitude is not None else 99))
    return [asdict(r) for r in (solar_system + deep_sky)[:limit]]
