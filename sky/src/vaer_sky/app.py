"""
HTTP API of the vaer-sky service. Internal only: called by the VÆR MCP
server on the Docker network, never exposed to clients.
"""

import warnings
from datetime import datetime, timedelta
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field, model_validator

from . import charts, events, visibility
from .ephemeris import ephemeris

# Skyfield/jplephem emit harmless numpy warnings for bodies at the
# observer's position (e.g. the Earth in Starplot's planet loops)
warnings.filterwarnings("ignore", category=RuntimeWarning, module="skyfield")
warnings.filterwarnings("ignore", category=RuntimeWarning, module="jplephem")

app = FastAPI(title="vaer-sky", description="Astronomy computations for VÆR (Skyfield, Starplot)")


class Location(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


class Window(Location):
    start: datetime
    end: datetime

    @model_validator(mode="after")
    def check_window(self):
        if self.end <= self.start:
            raise ValueError("end must be after start")
        return self


class MoonRequest(Location):
    times: list[datetime] = Field(min_length=1, max_length=500)


class VisibleRequest(Window):
    min_altitude: float = Field(default=25, ge=0, le=89)
    max_magnitude: float = Field(default=9, le=15)
    limit: int = Field(default=20, ge=1, le=120)

    @model_validator(mode="after")
    def check_length(self):
        if self.end - self.start > timedelta(hours=24):
            raise ValueError("window must be at most 24 hours")
        return self


class EventsRequest(Window):
    @model_validator(mode="after")
    def check_length(self):
        if self.end - self.start > timedelta(days=400):
            raise ValueError("range must be at most 400 days")
        return self


class Optic(BaseModel):
    type: Literal["reflector", "refractor", "binoculars"] = "reflector"
    focal_length: float | None = Field(default=None, gt=0, description="Telescope focal length (mm)")
    eyepiece_focal_length: float | None = Field(default=None, gt=0, description="Eyepiece focal length (mm)")
    eyepiece_fov: float | None = Field(default=None, gt=0, description="Eyepiece apparent field of view (degrees)")
    magnification: float | None = Field(default=None, gt=0, description="Binoculars magnification")
    fov: float | None = Field(default=None, gt=0, description="Binoculars true field of view (degrees)")

    @model_validator(mode="after")
    def check_fields(self):
        needed = ["magnification", "fov"] if self.type == "binoculars" else [
            "focal_length", "eyepiece_focal_length", "eyepiece_fov"]
        missing = [name for name in needed if getattr(self, name) is None]
        if missing:
            raise ValueError(f"{self.type} needs: {', '.join(missing)}")
        return self


class ChartRequest(Location):
    kind: Literal["horizon", "zenith", "optic"]
    time: datetime
    azimuth: float = Field(default=180, ge=0, lt=360, description="Horizon chart direction (180 = south)")
    target: str | None = None
    optic: Optic | None = None

    @model_validator(mode="after")
    def check_optic(self):
        if self.kind == "optic" and (not self.target or not self.optic):
            raise ValueError("optic charts need target and optic")
        return self


@app.get("/health")
def health():
    ephemeris()  # fails if the ephemeris is missing
    return {"status": "ok"}


@app.post("/moon")
def moon(request: MoonRequest):
    return {"points": visibility.moon_positions(request.lat, request.lon, request.times)}


@app.post("/visible")
def visible(request: VisibleRequest):
    return {
        "objects": visibility.visible_objects(
            request.lat, request.lon, request.start, request.end,
            min_altitude=request.min_altitude, max_magnitude=request.max_magnitude, limit=request.limit,
        )
    }


@app.post("/events")
def sky_events(request: EventsRequest):
    return {"events": events.find_events(request.lat, request.lon, request.start, request.end)}


@app.post("/chart", response_class=Response, responses={200: {"content": {"image/png": {}}}})
def chart(request: ChartRequest):
    try:
        if request.kind == "horizon":
            png = charts.horizon_chart(request.lat, request.lon, request.time, azimuth=request.azimuth)
        elif request.kind == "zenith":
            png = charts.zenith_chart(request.lat, request.lon, request.time)
        else:
            png = charts.optic_chart(
                request.lat, request.lon, request.time, request.target, request.optic.model_dump()
            )
    except charts.ChartError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return Response(content=png, media_type="image/png")
