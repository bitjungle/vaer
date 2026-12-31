# vaer-sky: astronomy computations (Skyfield, Starplot) for the VÆR MCP server.
# Internal service on the Docker network; not exposed to clients.

# --- Build stage: virtual environment with uv (cache kept out of the image) ---
FROM python:3.13-slim AS builder
COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-editable

# --- Runtime stage ---
FROM python:3.13-slim

# libcairo2: PNG export of charts (cairosvg)
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcairo2 \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --system --uid 1001 sky && mkdir -p /data && chown sky /data
COPY --from=builder /app/.venv /app/.venv

ENV STARPLOT_DATA_PATH=/data \
    PATH="/app/.venv/bin:$PATH"

USER sky
# Catalogs, fonts, DuckDB extension and JPL ephemeris, at build time
RUN python -m vaer_sky.setup_data

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health', timeout=4)"

CMD ["vaer-sky"]
