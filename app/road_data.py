"""Canonical prepared-road packages: verified SQLite downloads, setup selection and rounded map routes.

Only the pinned compressed catalog/package format is supported. A prior road install must be
reinstalled; no old origin, JSON reader or intermediate clipped artifact is a runtime fallback.
"""

import contextlib
from functools import lru_cache
import os
import re
import tempfile
import threading
import tomllib
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from app.config import (
    ROOT,
    ROAD_FOUND,
    ConfigError,
    backup_config,
    load_config,
    replace_text,
    set_auto_roads,
)
from app.roads import (
    FIND_M,
    RoadFile,
    entry,
    find_roads,
    haversine_m,
    local_xy,
    seg_distance,
)

DEFAULT_ROAD_GET = requests.get
RETRY_EVERY_H = 24  # hours between normal failed current-release downloads at startup
ROUTE_CLIP_M = 3000  # metres around the rounded public map point
ROUTE_TOLERANCE_M = 1  # metres of clipping tolerance in geometry checks
EXACT_DECIMALS = 4  # local settings precision, about ten metres
HALF_WORLD_DEG = 180
WORLD_DEG = 360
CHUNK_BYTES = 65536  # bytes read per bounded download chunk
CROSS_STEPS = 40  # segment bisections, below a millimetre
FOLDER_MODE = 0o700
FILE_MODE = 0o600
TILES_UNAVAILABLE = "tiles_unavailable"
OUTCOME_NAME = "outcome"
PENDING_NAME = "pending"
SIDE_WORDS = {
    "N": "north",
    "NE": "north-east",
    "E": "east",
    "SE": "south-east",
    "S": "south",
    "SW": "south-west",
    "W": "west",
    "NW": "north-west",
}
_LOCK = threading.Lock()


class RoadDataError(Exception):
    """A prepared road file couldn't be fetched, checked or written."""


@dataclass
class SetupResult:
    status: (
        str  # "written", "none", "not_built", "failed", "tiles_unavailable" or "kept"
    )
    lines: list[str] = field(default_factory=list)  # what setup prints


def data_dir(config_path: Path | None, env=os.environ, create: bool = True) -> Path:
    """ROAD_DATA_DIR, else road-data/ beside config.toml, else road-data/ in the app's folder. Created owner-only
    (create=False only names it: a check that must not make a folder)."""
    given = env.get("ROAD_DATA_DIR", "").strip()
    folder = (
        Path(given)
        if given
        else (Path(config_path).parent if config_path else ROOT) / "road-data"
    )
    if create:
        _make(folder)
    return folder


def _make(folder: Path):
    if not folder.is_dir():
        folder.mkdir(parents=True, exist_ok=True, mode=FOLDER_MODE)
        os.chmod(folder, FOLDER_MODE)


def _write(path: Path, data: bytes):
    """The file whole or not at all: a temporary file beside it, then a rename."""
    fd, name = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), FILE_MODE)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def mark_pending(folder: Path):
    """Leave the marker: the next start tries again. It holds no place, no hash, nothing about the home."""
    try:
        _make(folder)
        _write(folder / PENDING_NAME, b"")
    except OSError:
        pass


def record_outcome(folder: Path, outcome: str):
    """Leave setup's outcome beside the marker: the words only, nothing about the home."""
    try:
        _make(folder)
        _write(folder / OUTCOME_NAME, outcome.encode())
    except OSError:
        pass


def read_outcome(folder: Path) -> str | None:
    """The outcome setup recorded, or None (setup hasn't looked, or the record can't be read)."""
    try:
        text = (folder / OUTCOME_NAME).read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        return None
    return text if text in ("found", "none", "not_built", TILES_UNAVAILABLE) else None


def mark_tried(folder: Path, now: datetime):
    """After a try at start that failed too: the next try waits RETRY_EVERY_H."""
    if (folder / PENDING_NAME).exists():
        try:
            _write(folder / PENDING_NAME, now.isoformat().encode())
        except OSError:
            pass


def clear_pending(folder: Path):
    try:
        (folder / PENDING_NAME).unlink(missing_ok=True)
    except OSError:
        pass


def retry_due(folder: Path, now: datetime) -> bool:
    """A download failed and this start may try again: never tried at start yet, or the last try is RETRY_EVERY_H old."""
    try:
        text = (folder / PENDING_NAME).read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return False
    except (OSError, UnicodeError):
        return True
    if not text:
        return True
    try:
        tried = datetime.fromisoformat(text)
    except ValueError:
        return True
    aware = lambda t: t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    return aware(now) - aware(tried) >= timedelta(hours=RETRY_EVERY_H)


def _longitude(lon: float) -> float:
    """Keep valid longitudes exact; wrap the rest to [-180, 180), with +180 represented as -180."""
    return (
        lon
        if -HALF_WORLD_DEG <= lon < HALF_WORLD_DEG
        else (lon + HALF_WORLD_DEG) % WORLD_DEG - HALF_WORLD_DEG
    )


def _core_area(box, lat: float, lon: float) -> float | None:
    """Area of a core containing the place, with west/south in and east/north out. Never use the data margin."""
    try:
        w, s, e, n = (float(x) for x in box)
    except (TypeError, ValueError):
        return None
    lon = _longitude(lon)
    return (e - w) * (n - s) if w <= lon < e and s <= lat < n else None


def _cut(inside, a: list, b: list) -> list:
    """The point of a-b where it leaves the circle, a inside and b outside: the last inside point of CROSS_STEPS halvings."""
    lo, hi = 0.0, 1.0
    for _ in range(CROSS_STEPS):
        mid = (lo + hi) / 2
        if inside([a[0] + (b[0] - a[0]) * mid, a[1] + (b[1] - a[1]) * mid]):
            lo = mid
        else:
            hi = mid
    return [a[0] + (b[0] - a[0]) * lo, a[1] + (b[1] - a[1]) * lo]


def _nearest(to_xy, a: list, b: list) -> list:
    """The point of a-b nearest the circle's centre, in flat metres around it."""
    (ax, ay), (bx, by) = to_xy(*a), to_xy(*b)
    dx, dy = bx - ax, by - ay
    len2 = dx * dx + dy * dy
    t = 0.0 if len2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / len2))
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]


def _clip(line: list, inside, to_xy) -> list[list]:
    """The pieces of a line inside the circle: inside points kept, a segment cut where it crosses the circle."""
    out, cur = [], []
    if inside(line[0]):
        cur = [line[0]]
    for a, b in zip(line, line[1:]):
        ia, ib = bool(cur), inside(b)
        if ia and ib:
            cur.append(b)
        elif ia:
            cur.append(_cut(inside, a, b))
            out.append(cur)
            cur = []
        elif ib:
            cur = [_cut(inside, b, a), b]
        else:
            m = _nearest(
                to_xy, a, b
            )  # both ends outside: the segment may still pass through the circle
            if inside(m):
                out.append([_cut(inside, m, a), _cut(inside, m, b)])
    if cur:
        out.append(cur)
    return [piece for piece in out if len(piece) >= 2]


@lru_cache(maxsize=1)
def _prepared_lines(path, stamp, lat, lon):
    """Concurrent map requests reuse the same validated neighborhood read."""
    from app.road_store import read_roads

    data, _ = read_roads(path, lat, lon)
    lines = {}
    for f in data.features:
        p = f["properties"]
        if (key := p.get("g")) and not p.get("l") and not p.get("t"):
            lines.setdefault(key, []).append(f["geometry"]["coordinates"])
    return lines


def _road_words(e: dict) -> str:
    side = SIDE_WORDS.get(e.get("side"), "")
    return (
        f"{e['name']} ({e.get('kind', 'highway')}, {e.get('band')}"
        + (f", to the {side}" if side else "")
        + ")"
    )


def _lines(entries: list[dict]) -> list[str]:
    followed = [e for e in entries if e.get("on")]
    if followed:
        return [
            "Roads: "
            + "; ".join(_road_words(e) for e in followed)
            + '. To change which roads you follow, open Neighborhood → Road exhaust → Roads.'
        ]
    if entries:
        return [
            'Roads: none near enough to follow. See the main roads within 1 km in Neighborhood → Road exhaust → Roads.'
        ]
    return ["Roads: no main road within 1 km."]


class _Moved(Exception):
    """config.toml's place changed while the roads were looked up."""


def _exact_place(raw: dict) -> tuple[float, float] | None:
    place = raw.get("place", {})
    try:
        return round(float(place["lat"]), EXACT_DECIMALS), round(
            float(place["lon"]), EXACT_DECIMALS
        )
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


def _config_at(config_path, place, stored_country):
    try:
        text = Path(config_path).read_text(encoding="utf-8")
        raw = tomllib.loads(text)
        if location_identity(raw) != (place, stored_country):
            raise _Moved
    except (UnicodeError, tomllib.TOMLDecodeError):
        raise ConfigError("config.toml can't be read") from None
    return text


def _country(raw):
    place = raw.get("place")
    code = place.get("country") if isinstance(place, dict) else None
    return code if isinstance(code, str) and re.fullmatch("[A-Z]{2}", code) else None


def location_identity(raw):
    """The precise saved point and country used to select roads."""
    return _exact_place(raw), _country(raw)


def _moved_result():
    return SetupResult(
        TILES_UNAVAILABLE,
        ["Roads: the saved place changed during lookup. Run ./homeair setup again."],
    )


def _write_roads(
    config_path: Path,
    entries: list[dict],
    place: tuple[float, float],
    *,
    stored_country=None,
    before_write=None,
):
    """With the save lock held, write only if the config still names the same place."""
    text = _config_at(config_path, place, stored_country)
    new = set_auto_roads(text, entries)
    if new != text:
        load_config(
            {"CONFIG_TOML": new}
        )  # never write a file the app can't start with
    if before_write is not None:
        before_write()
    if new == text:
        return
    backup_config(config_path)
    replace_text(config_path, new)


def _near_unknown(lat, lon, data):
    to_xy = local_xy(lat, lon)
    for f in data.near(lat, lon, FIND_M):
        if f["properties"].get("u"):
            points = [to_xy(*p) for p in f["geometry"]["coordinates"]]
            if any(
                seg_distance((0, 0), a, b)[0] <= FIND_M
                for a, b in zip(points, points[1:])
            ):
                return True
    return False


def _prepared_setup(config_path, place, country, stored_country, folder, get, lock):
    from app.prepared_area import TileUnavailable
    from app.road_store import RoadStoreError
    from app.prepared_catalog import (
        EMPTY,
        RELEASE_VERSION,
        ensure_archive,
        release_document,
        saved_name,
        select,
    )

    found = []
    try:
        if not country:
            result = SetupResult(
                "not_built", ["Roads: no country was found for the place."]
            )
        else:
            doc = release_document(folder, RELEASE_VERSION, get)
            area, base, item = select(doc, place, country)
            if item is None:
                result = SetupResult(
                    "not_built", ["Roads: road data isn't built for your area yet."]
                )
            elif item is EMPTY:
                result = SetupResult("none", _lines([]))
            else:
                archive = ensure_archive(base, folder, item, get)
                from app.road_store import read_roads

                data, _ = read_roads(archive, *area.center)
                data.country = country
                lat, lon = place[0], _longitude(place[1])
                selected = find_roads(lat, lon, data)
                if not selected and _near_unknown(lat, lon, data):
                    raise TileUnavailable("nearby road geometry couldn't be verified")
                found = [
                    entry(road, saved_name(RELEASE_VERSION, item), country)
                    for road in selected
                ]
                result = SetupResult("written" if found else "none", _lines(found))
    except (OSError, RoadDataError, TileUnavailable, RoadStoreError):
        result = SetupResult(
            "failed",
            [
                "Roads: couldn't get the road data; Home Air on this computer tries again at its next start, at most once a day."
            ],
        )
    # Keep the outcome and retry marker with the same location as the road write.
    with lock:
        try:
            _write_roads(
                config_path,
                found,
                place,
                stored_country=stored_country,
                before_write=(lambda: mark_pending(folder))
                if result.status == "failed"
                else None,
            )
        except _Moved:
            return _moved_result()
        except (OSError, ConfigError):
            record_outcome(folder, TILES_UNAVAILABLE)
            return SetupResult(
                TILES_UNAVAILABLE, ["Roads: the settings couldn't be saved."]
            )
        if result.status != "failed":
            clear_pending(folder)
            record_outcome(folder, "found" if found else result.status)
    return result


def route_stretch(folder, name, key, lat2, lon2):
    """Read only a verified current package; clip around the rounded point, never the exact home."""
    from app.prepared_catalog import SAVED_PACKAGE, saved_archive
    from app.prepared_area import TileUnavailable
    from app.road_store import RoadStoreError

    if not isinstance(name, str) or not SAVED_PACKAGE.fullmatch(name):
        return None
    lon2 = _longitude(lon2)
    try:
        archive = saved_archive(folder, name, offline=True)
        if archive is None:
            return None
        st = archive.stat()
        stamp = st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size
        with _LOCK:
            lines = _prepared_lines(archive, stamp, lat2, lon2).get(key, [])
    except (OSError, TileUnavailable, RoadStoreError):
        return None
    inside = lambda p: haversine_m(lat2, lon2, p[1], p[0]) <= ROUTE_CLIP_M
    to_xy = local_xy(lat2, lon2)
    return [piece for line in lines for piece in _clip(line, inside, to_xy)]


def setup_roads(
    config_path,
    previous,
    get=requests.get,
    lock=None,
    *,
    country=None,
    expected_location=None,
    tile_catalog=None,
):
    """Look up the saved place using one pinned catalog. Downloads run outside the write lock.

    A developer-supplied catalog must match that same release; it cannot introduce another format.
    A browser save supplies the exact point and country it initiated. Check that identity
    before starting and again before writing. Same-place roads keep their switches.
    """
    from app.prepared_catalog import RELEASE_VERSION, RELEASES, SAVED_PACKAGE
    from app.prepared_transport import _verified

    lock = contextlib.nullcontext() if lock is None else lock
    try:
        raw = tomllib.loads(Path(config_path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, tomllib.TOMLDecodeError):
        return SetupResult(
            "failed",
            ["Roads: config.toml can't be read, so the roads weren't looked up."],
        )
    place, stored_country = location_identity(raw)
    if expected_location is not None:
        if (place, stored_country) != expected_location:
            return _moved_result()
        country = stored_country
    else:
        country = country or stored_country
    if place is None:
        return SetupResult("none", [])
    folder = data_dir(config_path, create=False)
    if tile_catalog is not None:
        try:
            _, size, digest = RELEASES[RELEASE_VERSION]
            with Path(tile_catalog).open("rb") as stream:
                packed = stream.read(size + 1)
            if not _verified(packed, size, digest):
                raise ValueError
            _make(folder)
            _write(folder / f"prepared-index-v{RELEASE_VERSION}.json.gz", packed)
        except (OSError, ValueError):
            return SetupResult(
                TILES_UNAVAILABLE,
                ["Roads: the local catalog does not match this app's road release."],
            )
    auto = [
        r
        for r in raw.get("roads", [])
        if isinstance(r, dict) and r.get("found") == ROAD_FOUND
    ]
    same_country = all(r.get("country") == country for r in auto)
    current = all(
        isinstance(r.get("data"), str) and SAVED_PACKAGE.fullmatch(r["data"])
        for r in auto
    )
    if (
        previous is not None
        and auto
        and current
        and same_country
        and tuple(round(n, EXACT_DECIMALS) for n in previous) == place
    ):
        return SetupResult("kept", _lines(auto))
    return _prepared_setup(
        config_path, place, country, stored_country, folder, get, lock
    )


def retry_at_start(config_path, now, get=requests.get, lock=None):
    """Retry a failed current-release lookup, at most once a day. No migration of earlier releases."""
    folder = data_dir(config_path, create=False)
    if not retry_due(folder, now):
        return None
    # Only current setup writes a country. An old countryless marker is not resumable.
    try:
        if not _country(tomllib.loads(Path(config_path).read_text(encoding="utf-8"))):
            clear_pending(folder)
            return None
    except (OSError, ValueError, UnicodeError):
        return None
    res = setup_roads(config_path, None, get, lock)
    if res.status == "failed":
        mark_tried(folder, now)
    return res


def cache_files(folder, roads, get=requests.get):
    """Restore only exact current-format packages referenced by settings, with pinned integrity checks."""
    from app.prepared_area import TileUnavailable
    from app.prepared_catalog import SAVED_PACKAGE, saved_archive

    failed = []
    for name in sorted({r.data for r in roads if r.found == ROAD_FOUND and r.data}):
        if not SAVED_PACKAGE.fullmatch(name):
            failed.append(name)
            continue
        try:
            if saved_archive(folder, name, get) is None:
                failed.append(name)
        except TileUnavailable:
            failed.append(name)
    return failed
