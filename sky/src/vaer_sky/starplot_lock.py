"""
One request at a time inside Starplot.

Starplot reads its catalogs through a single shared DuckDB connection and
draws with matplotlib; neither is safe to use from several threads at once.
FastAPI runs each request in a worker thread, so a client that calls two sky
tools in parallel (for example a chart and a visible-objects lookup) would
otherwise fail with a DuckDB "closed pending query result" error.

Skyfield calculations do not need this lock.
"""

import threading
from functools import wraps

_lock = threading.Lock()


def one_at_a_time(function):
    """Run the decorated function while holding the Starplot lock."""

    @wraps(function)
    def wrapper(*args, **kwargs):
        with _lock:
            return function(*args, **kwargs)

    return wrapper
