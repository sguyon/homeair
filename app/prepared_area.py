"""Coverage-window math only. Prepared packages do not use a vector tile decoder."""
import math
from dataclasses import dataclass
from app.config import PLACE_DECIMALS
from app.road_data import ROUTE_CLIP_M
from app.roads import CALM_REACH_M,EARTH_R_M,FIND_M

ZOOM = 14  # OpenMapTiles zoom used by the replay; finer levels are not required

TILE_COUNT = 2 ** ZOOM  # columns and rows per axis in the z14 Web Mercator grid

MERCATOR_LIMIT = 85.0511287798066  # degrees: northern/southern edge of the Web Mercator square

HALF_CELL_DEG = 0.5 * 10 ** -PLACE_DECIMALS  # degrees: maximum change from rounding each axis

METRES_PER_LAT_DEG = math.pi * EARTH_R_M / 180  # metres of north/south displacement per degree

MAX_TILES = 36  # tiles: provisional local pilot budget including the full route envelope

WIDE_PILOT_TILES = 64  # tiles: higher-latitude local catalog experiment at the same resolution

POLAR_PILOT_TILES = 256  # tiles: explicit local polar catalog; decoder byte and work caps still apply

MAX_PACKED = 8_000_000  # bytes: total archive tile blobs per lookup

class TileUnavailable(Exception):
    """The local snapshot cannot give a complete answer for the rounded area."""


class AreaOutsideCoverage(TileUnavailable):
    """The lookup window cannot be represented within the supported bounds."""

def _tile_xy(lat, lon):
    radians = math.radians(lat)
    return ((lon + 180) / 360 * TILE_COUNT,
            (1 - math.asinh(math.tan(radians)) / math.pi) / 2 * TILE_COUNT)

def _longitude_near(lon, center):
    return center + ((lon - center + 180) % 360 - 180)

@dataclass(frozen=True)
class Area:
    center: tuple[float, float]
    tiles: tuple[tuple[int, int], ...]

    def longitude(self, lon):
        return _longitude_near(lon, self.center[1])

def plan_area(lat, lon, *, wide_pilot=False, polar_pilot=False):
    """The complete z14 rectangle for route, selection and rounding displacement."""
    if not (math.isfinite(lat) and -90 <= lat <= 90 and math.isfinite(lon) and -180 <= lon <= 180):
        raise TileUnavailable("invalid place")
    lat, lon = round(lat, PLACE_DECIMALS) or 0.0, _longitude_near(round(lon, PLACE_DECIMALS), 0)
    # The same center must produce the same area, including when there are
    # several exact homes in the cell. Size longitude at the envelope's furthest latitude.
    reach = max(ROUTE_CLIP_M, CALM_REACH_M, FIND_M)
    dlat = HALF_CELL_DEG + reach / METRES_PER_LAT_DEG
    if abs(lat) + dlat >= MERCATOR_LIMIT:
        raise AreaOutsideCoverage("area extends past the Web Mercator limit")
    dlon = HALF_CELL_DEG + reach / (METRES_PER_LAT_DEG * math.cos(math.radians(abs(lat) + dlat)))
    x0, y0 = _tile_xy(lat + dlat, lon - dlon)
    x1, y1 = _tile_xy(lat - dlat, lon + dlon)
    columns = range(math.floor(x0), math.floor(x1) + 1)
    rows = range(math.floor(y0), math.floor(y1) + 1)
    budget = POLAR_PILOT_TILES if polar_pilot else WIDE_PILOT_TILES if wide_pilot else MAX_TILES
    if len(columns) * len(rows) > budget:
        raise AreaOutsideCoverage("tile count exceeds the lookup budget")
    return Area((lat, lon), tuple((x % TILE_COUNT, y) for x in columns for y in rows))
