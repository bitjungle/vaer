"""
Download the data vaer-sky needs, at image build time (never at runtime):
Starplot's fonts and catalogs, the DuckDB spatial extension, and the JPL
ephemeris. Like `starplot setup`, but skips the magnitude 16 star catalog
(134 MB), which VÆR's charts don't use.
"""

from starplot.data import catalogs, db
from starplot.svg.fonts import download_fonts

from .ephemeris import ephemeris

NEEDED_CATALOGS = [
    catalogs.BIG_SKY_MAG11,  # Starplot's default star catalog
    catalogs.OPEN_NGC,  # deep-sky objects, incl. Messier
    catalogs.CONSTELLATIONS_IAU,
    catalogs.CONSTELLATION_BORDERS,
    catalogs.MILKY_WAY,
]


def main() -> None:
    db.connect()  # installs the DuckDB spatial extension
    download_fonts()
    for catalog in NEEDED_CATALOGS:
        catalog.download_if_not_exists(silent=True)
    ephemeris()  # downloads de440s.bsp
    print("vaer-sky data ready")


if __name__ == "__main__":
    main()
