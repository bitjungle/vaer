"""
Sky charts with Starplot, returned as PNG bytes:
- horizon: the sky above the horizon in one direction (default south, where
  objects culminate as seen from the Nordic countries)
- zenith: the whole sky overhead
- optic: a target as seen through a telescope or binoculars
"""

import tempfile
from datetime import datetime
from pathlib import Path

from starplot import DSO, CollisionHandler, HorizonPlot, Observer, OpticPlot, ZenithPlot, _
from starplot.models import Binoculars, Reflector, Refractor
from starplot.styles import PlotStyle, extensions
from skyfield.api import wgs84

from .ephemeris import PLANETS, earth, ephemeris, timescale
from .starplot_lock import one_at_a_time

NIGHT_STYLE = PlotStyle().extend(extensions.BLUE_DARK, extensions.MAP)

# Offset for optic charts centred on a planet (see resolve_target)
DEFLECTION_OFFSET_DEG = 0.0005

# Planet labels matter more than constellation lines: always place them
PLANET_LABELS = CollisionHandler(allow_constellation_line_collisions=True, plot_on_fail=True)


class ChartError(ValueError):
    """Invalid chart request (unknown target, target below the horizon...)."""


def _export(plot) -> bytes:
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "chart.png"
        plot.export(str(path))
        return path.read_bytes()


def _decorate(plot, time: datetime, lat: float, lon: float,
              magnitude_limit: float, messier_limit: float) -> None:
    plot.constellations()
    plot.milky_way()
    plot.stars(where=[_.magnitude < magnitude_limit], where_labels=[_.magnitude < 2])
    plot.messier(where=[_.magnitude < messier_limit], where_true_size=[False])
    _mark_planets(plot, time, lat, lon)
    plot.moon(show_phase=True)
    plot.constellation_labels()


@one_at_a_time
def horizon_chart(lat: float, lon: float, time: datetime, azimuth: float = 180,
                  resolution: int = 1800) -> bytes:
    observer = Observer(lat=lat, lon=lon, dt=time)
    plot = HorizonPlot(
        altitude=(0, 60),
        azimuth=(azimuth - 60, azimuth + 60),
        observer=observer,
        style=PlotStyle().extend(extensions.BLUE_DARK, extensions.MAP, extensions.GRADIENT_NIGHT),
        resolution=resolution,
        scale=0.9,
    )
    _decorate(plot, time, lat, lon, magnitude_limit=5, messier_limit=9)
    plot.gridlines()
    return _export(plot)


@one_at_a_time
def zenith_chart(lat: float, lon: float, time: datetime, resolution: int = 1800) -> bytes:
    observer = Observer(lat=lat, lon=lon, dt=time)
    plot = ZenithPlot(observer=observer, style=NIGHT_STYLE, resolution=resolution, scale=0.9)
    _decorate(plot, time, lat, lon, magnitude_limit=4.6, messier_limit=8)
    plot.horizon()
    return _export(plot)


def resolve_target(target: str, time: datetime, lat: float, lon: float) -> tuple[float, float, str]:
    """
    RA/Dec (degrees) of a Messier object (e.g. "M42") or a planet/Moon.
    Planets and the Moon are seen from the observer (topocentric), which
    matters for the Moon (parallax up to about 1°) and matches Starplot.
    """
    key = target.strip()
    if key.upper().startswith("M") and key[1:].isdigit():
        dso = DSO.get(m=key[1:])
        if dso is None:
            raise ChartError(f"Unknown Messier object: {target}")
        return dso.ra, dso.dec, key.upper()
    planets = {name.lower(): ephemeris_key for name, ephemeris_key in PLANETS.items()}
    planets["moon"] = "moon"
    if key.lower() in planets:
        t = timescale().from_datetime(time)
        observer = earth() + wgs84.latlon(lat, lon)
        ra, dec, _d = observer.at(t).observe(ephemeris()[planets[key.lower()]]).radec()
        # Centre a hair (about 2 arcseconds) off the body: Skyfield's light
        # deflection divides by the angle to deflecting bodies such as
        # Jupiter, so a field centred exactly on one yields NaN
        return ra.hours * 15, dec.degrees + DEFLECTION_OFFSET_DEG, key.capitalize()
    raise ChartError(f"Unknown target: {target}. Use a Messier number (e.g. M42), a planet or the Moon.")


def _mark_planets(plot, time: datetime, lat: float, lon: float) -> None:
    """
    Planets as labelled markers, for all chart kinds. Starplot's planets()
    can't be used: in optic and horizon views it checks each planet's own
    position as if it were a star, and Skyfield's light deflection by that
    planet then divides by zero (an exception on x86, NaN elsewhere).
    Positions are nudged by DEFLECTION_OFFSET_DEG for the same reason.
    """
    t = timescale().from_datetime(time)
    observer = earth() + wgs84.latlon(lat, lon)
    for name, key in PLANETS.items():
        ra, dec, _d = observer.at(t).observe(ephemeris()[key]).radec()
        ra_deg, dec_deg = ra.hours * 15, dec.degrees + DEFLECTION_OFFSET_DEG
        if plot.in_bounds(ra_deg, dec_deg):
            plot.marker(
                ra=ra_deg, dec=dec_deg, label=name,
                style={
                    "marker": {"symbol": "circle", "size": 28, "fill": "#f2e6c9", "stroke": "#f2e6c9"},
                    # Starplot's default label has no fill (invisible text)
                    "label": {"font_size": 30, "fill": "#f2e6c9", "font_weight": 700},
                },
                collision_handler=PLANET_LABELS,
            )


@one_at_a_time
def optic_chart(lat: float, lon: float, time: datetime, target: str, optic: dict,
                resolution: int = 1600) -> bytes:
    ra, dec, label = resolve_target(target, time, lat, lon)
    kind = optic.get("type", "reflector")
    if kind == "binoculars":
        instrument = Binoculars(magnification=optic["magnification"], fov=optic["fov"])
    else:
        model = Refractor if kind == "refractor" else Reflector
        instrument = model(
            focal_length=optic["focal_length"],
            eyepiece_focal_length=optic["eyepiece_focal_length"],
            eyepiece_fov=optic["eyepiece_fov"],
        )
    observer = Observer(lat=lat, lon=lon, dt=time)
    try:
        plot = OpticPlot(
            ra=ra, dec=dec, optic=instrument, observer=observer,
            style=PlotStyle().extend(extensions.GRAYSCALE_DARK, extensions.OPTIC),
            resolution=resolution, autoscale=True,
        )
    except ValueError as error:  # raised when the target is below the horizon
        raise ChartError(f"{label} is below the horizon at {time.isoformat()}: {error}") from error
    # Deep-sky objects an observer can expect to see with this instrument;
    # objects without a catalogued magnitude are mostly faint galaxies
    dso_limit = 9 if kind == "binoculars" else 11
    plot.stars(where=[_.magnitude < 11])  # catalog goes to magnitude 11
    plot.dsos(where=[_.magnitude < dso_limit], where_true_size=[True])
    _mark_planets(plot, time, lat, lon)
    plot.moon(true_size=True, show_phase=True)
    plot.info()
    return _export(plot)
