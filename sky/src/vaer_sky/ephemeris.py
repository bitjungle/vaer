"""
Shared Skyfield ephemeris and timescale.

Uses the same data directory as Starplot (STARPLOT_DATA_PATH) and the same
JPL ephemeris (DE440s, 1849-2150), downloaded at image build time.
"""

from functools import lru_cache

from skyfield.api import Loader
from starplot import settings

EPHEMERIS_FILE = "de440s.bsp"


@lru_cache(maxsize=1)
def loader() -> Loader:
    return Loader(str(settings.data_path))


@lru_cache(maxsize=1)
def ephemeris():
    return loader()(EPHEMERIS_FILE)


@lru_cache(maxsize=1)
def timescale():
    return loader().timescale()


def earth():
    return ephemeris()["earth"]


# Solar system bodies offered as targets, with their ephemeris keys
PLANETS: dict[str, str] = {
    "Mercury": "mercury",
    "Venus": "venus",
    "Mars": "mars barycenter",
    "Jupiter": "jupiter barycenter",
    "Saturn": "saturn barycenter",
    "Uranus": "uranus barycenter",
    "Neptune": "neptune barycenter",
}
