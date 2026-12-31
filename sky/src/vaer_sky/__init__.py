"""vaer-sky: astronomy computations (Skyfield, Starplot) for the VÆR MCP server."""

import os


def main() -> None:
    import uvicorn

    uvicorn.run(
        "vaer_sky.app:app",
        host=os.environ.get("SKY_HOST", "0.0.0.0"),
        port=int(os.environ.get("SKY_PORT", "8000")),
        log_level=os.environ.get("SKY_LOG_LEVEL", "info"),
    )
