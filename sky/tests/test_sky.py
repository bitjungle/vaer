"""
Tests for vaer-sky. Reference values are well-known 2025 events and MET's
Sunrise 3.0 values for Skien (59.21 N, 9.61 E).
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from vaer_sky.app import app
from vaer_sky.charts import horizon_chart
from vaer_sky.events import find_events
from vaer_sky.visibility import _messier_catalog, compass, moon_positions, visible_objects

SKIEN = (59.21, 9.61)
UTC = timezone.utc
client = TestClient(app)


def test_moon_altitude_matches_met():
    # MET Sunrise 3.0: high moon 2027-01-01 06:15 UTC at 14.74°
    [point] = moon_positions(*SKIEN, [datetime(2027, 1, 1, 6, 15, tzinfo=UTC)])
    assert point["altitude"] == pytest.approx(14.7, abs=0.3)
    assert 30 <= point["illumination"] <= 40


def test_visible_objects_on_a_january_night():
    objects = visible_objects(*SKIEN, datetime(2027, 1, 6, 19, tzinfo=UTC), datetime(2027, 1, 7, 4, tzinfo=UTC))
    names = [o["name"] for o in objects]
    assert "Jupiter" in names and "M42" in names
    # Planets first, then deep-sky objects
    kinds = [o["kind"] for o in objects]
    assert kinds.index("deep_sky") > kinds.index("planet")
    m42 = next(o for o in objects if o["name"] == "M42")
    assert m42["common_name"] == "Orion Nebula"
    # Declination -5.4° culminates at about 25.4° from 59.2° N
    assert m42["max_altitude"] == pytest.approx(25.4, abs=0.5)
    assert m42["direction_at_max"] == "S"


def test_compass():
    assert [compass(a) for a in (0, 44, 90, 180, 300, 359)] == ["N", "NE", "E", "S", "NW", "N"]


@pytest.fixture(scope="module")
def events_2025():
    return find_events(*SKIEN, datetime(2025, 1, 1, tzinfo=UTC), datetime(2025, 12, 31, tzinfo=UTC))


def _first(events, kind, **details):
    return next(e for e in events if e["type"] == kind and all(e["details"].get(k) == v for k, v in details.items()))


def test_known_2025_events(events_2025):
    assert _first(events_2025, "opposition", planet="Mars")["time"].startswith("2025-01-16")
    assert _first(events_2025, "opposition", planet="Saturn")["time"].startswith("2025-09-21")
    eclipses = [e for e in events_2025 if e["type"] == "lunar_eclipse"]
    assert [e["time"][:10] for e in eclipses] == ["2025-03-14", "2025-09-07"]
    # The March eclipse happened with the moon below the horizon in Norway
    assert eclipses[0]["visible_from_location"] is False
    assert _first(events_2025, "meteor_shower", shower="Perseids")["time"].startswith("2025-08-1")


def test_bright_nordic_summer_nights(events_2025):
    # Venus' June morning elongation: at 59° N the sky barely gets past civil
    # twilight in June, and Venus is still below the horizon then
    venus = _first(events_2025, "greatest_elongation", planet="Venus", sky="morning")
    altitude = venus["details"]["max_altitude_in_darkness"]
    assert altitude is None or altitude < 5
    assert venus["visible_from_location"] is False
    # Mid-June has no nautical darkness at all in southern Norway
    night = find_events(*SKIEN, datetime(2025, 6, 10, tzinfo=UTC), datetime(2025, 6, 30, tzinfo=UTC))
    full_moon = next(e for e in night if e["type"] == "full_moon")
    assert full_moon["time"].startswith("2025-06-11")


def test_api_validation_and_chart():
    assert client.get("/health").json() == {"status": "ok"}
    bad = client.post("/visible", json={"lat": 59.2, "lon": 9.6, "start": "2027-01-07T00:00:00Z", "end": "2027-01-06T00:00:00Z"})
    assert bad.status_code == 422
    response = client.post("/chart", json={"kind": "zenith", "lat": 59.2, "lon": 9.6, "time": "2027-01-06T21:00:00Z"})
    assert response.status_code == 200 and response.headers["content-type"] == "image/png"
    assert response.content[:8] == b"\x89PNG\r\n\x1a\n"


def test_optic_chart_below_horizon_is_a_clear_error():
    response = client.post("/chart", json={
        "kind": "optic", "lat": 59.2, "lon": 9.6, "time": "2027-01-06T12:00:00Z", "target": "M42",
        "optic": {"type": "reflector", "focal_length": 1200, "eyepiece_focal_length": 25, "eyepiece_fov": 52},
    })
    assert response.status_code == 422
    assert "below the horizon" in response.json()["detail"]


@pytest.mark.parametrize("target", ["Jupiter", "Saturn", "Moon"])
def test_optic_chart_centred_on_planets(target):
    # A field centred exactly on Jupiter or Saturn used to fail (NaN from
    # light deflection); binoculars with apparent field 65° (6.5° true)
    response = client.post("/chart", json={
        "kind": "optic", "lat": 59.21, "lon": 9.61, "time": "2027-01-07T01:00:00Z", "target": target,
        "optic": {"type": "binoculars", "magnification": 10, "fov": 65},
    })
    assert response.status_code in (200, 422)
    if response.status_code == 422:
        assert "below the horizon" in response.json()["detail"]
        assert "nan" not in response.json()["detail"]


def test_optic_chart_with_a_planet_in_the_field():
    # Jupiter is next to M44 (Beehive) in January 2027; Starplot's planets()
    # failed on x86 for any optic view with Jupiter in the field
    response = client.post("/chart", json={
        "kind": "optic", "lat": 59.21, "lon": 9.61, "time": "2027-01-07T01:00:00Z", "target": "M44",
        "optic": {"type": "reflector", "focal_length": 1200, "eyepiece_focal_length": 25, "eyepiece_fov": 52},
    })
    assert response.status_code == 200
    assert response.content[:8] == b"\x89PNG\r\n\x1a\n"


@pytest.mark.parametrize("kind", ["horizon", "zenith"])
def test_horizon_and_zenith_charts_with_planets_up(kind):
    # Jupiter, Mars and Uranus are above the horizon; Starplot's planets()
    # failed on x86 in horizon charts (light deflection)
    response = client.post("/chart", json={"kind": kind, "lat": 59.21, "lon": 9.61, "time": "2027-01-07T01:00:00Z"})
    assert response.status_code == 200
    assert response.content[:8] == b"\x89PNG\r\n\x1a\n"


def test_parallel_requests_share_starplot_safely():
    # Clients call several sky tools at once, and FastAPI runs each request in
    # its own thread. Starplot's shared DuckDB connection must not be used by
    # two threads at the same time.
    _messier_catalog.cache_clear()
    time = datetime(2027, 1, 1, 22, 50, tzinfo=UTC)

    def chart():
        return horizon_chart(*SKIEN, time, resolution=600)

    def visible():
        return visible_objects(*SKIEN, time, time + timedelta(hours=1))

    jobs = [chart, visible, chart, visible]
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        results = [future.result() for future in [pool.submit(job) for job in jobs]]
    assert all(results)
