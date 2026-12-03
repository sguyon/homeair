"""A prepared road package. Setup needs only the spatial lookup, not a vector tile decoder."""
from contextlib import closing
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import sqlite3
import struct
import time

from app.roads import BUCKET_DEG, CLASS_ORDER, M_PER_DEG, RoadFile

FORMAT_ID = 0x48415244  # File identifier for a Home Air road database.
FORMAT_VERSION = 1  # Prepared road schema version, independent of package release tags.
MAX_LOOKUP_SECONDS = 10  # seconds: the same neighborhood read deadline as the tile reader
MAX_PIECES = 60_000  # geometry rows: bound a single nearby lookup
MAX_POINTS = 200_000  # vertices: bound decoded geometry per lookup
MAX_CELL_REFS = 2_000_000  # cell references: bound the local road model before it indexes geometry
MAX_PIECE_BYTES = MAX_POINTS * 16  # bytes: two IEEE-754 double coordinates per vertex
SQLITE_PROGRESS_OPS = 1000  # VM steps between time checks.
DECIMAL_SCALE = 10_000_000  # degrees: losslessly encode the source's short decimal coordinates
MERCATOR_GRID = 2**26  # integer MVT coordinates: zoom 14 with 4096 units per tile
QUERY_BATCH = 256  # SQL parameters: avoid depending on a build's SQLite variable limit
PAGE_BYTES = 16_384  # bytes: larger pages for compact bulk-packed geometry.
CLASSES = tuple(CLASS_ORDER)
FLAG_BITS = {"u": 4, "t": 8, "l": 16}
ACTIVE_METRICS = {"aadt", "trucks_pct"}  # Counts the current road rules know how to use.
METRIC_NAME = re.compile(r"[a-z][a-z0-9_]{0,47}")
MAX_OBSERVATION_BYTES = 16_384  # bytes: cap a supplemental observation's JSON value.


class RoadStoreError(Exception):
    """A prepared road package could not be read or trusted."""


@dataclass(frozen=True)
class Observation:
    kind: str
    value: object
    year: int
    source: str
    method: str

    def __post_init__(self):
        if (not isinstance(self.kind, str) or not METRIC_NAME.fullmatch(self.kind)
                or (self.kind in ACTIVE_METRICS and (type(self.value) is not int or self.value < 0))
                or (self.kind == "trucks_pct" and self.value > 100)
                or type(self.year) is not int or not 1900 <= self.year <= 2100
                or not isinstance(self.source, str) or not self.source.startswith("https://")
                or not isinstance(self.method, str) or not self.method):
            raise ValueError("invalid road observation")
        if self.kind not in ACTIVE_METRICS and len(_json(self.value).encode()) > MAX_OBSERVATION_BYTES:
            raise ValueError("supplemental observation exceeds the byte limit")

    def packed(self):
        return self.value if self.kind in ACTIVE_METRICS else _json(self.value).encode()


_SCHEMA = """
CREATE TABLE metadata (country TEXT NOT NULL, snapshot TEXT NOT NULL);
CREATE TABLE roads (id INTEGER PRIMARY KEY, key TEXT NOT NULL, props TEXT NOT NULL);
CREATE TABLE pieces (id INTEGER PRIMARY KEY, road INTEGER REFERENCES roads(id), props BLOB NOT NULL, line BLOB NOT NULL);
CREATE TABLE spatial (y INTEGER, x INTEGER, pieces BLOB NOT NULL, PRIMARY KEY(y, x)) WITHOUT ROWID;
CREATE TABLE observations (
    piece INTEGER REFERENCES pieces(id), kind TEXT, value INTEGER NOT NULL,
    year INTEGER NOT NULL, source TEXT NOT NULL, method TEXT NOT NULL,
    PRIMARY KEY(piece, kind)
) WITHOUT ROWID;
"""


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _encode_props(props):
    if (props.get("c") in CLASSES and set(props) <= {"c", *FLAG_BITS}
            and all(type(props[k]) is int and props[k] == 1 for k in props if k != "c")):
        return CLASSES.index(props["c"]) | sum(FLAG_BITS[k] for k in props if k != "c")
    return _json(props)


def _decode_props(encoded):
    if type(encoded) is int:
        if not 0 <= encoded <= 31 or (encoded & 3) >= len(CLASSES):
            raise ValueError("invalid compact road properties")
        return {"c": CLASSES[encoded & 3], **{k: 1 for k, bit in FLAG_BITS.items() if encoded & bit}}
    return json.loads(encoded)


def _varint(out, n):
    while n >= 128:
        out.append((n & 127) | 128)
        n >>= 7
    out.append(n)


def _varints(raw):
    num = shift = 0
    for byte in raw:
        num |= (byte & 127) << shift
        if byte < 128:
            yield num
            num = shift = 0
        else:
            shift += 7
            if shift >= 40:
                raise ValueError("oversize spatial or geometry integer")
    if shift:
        raise ValueError("truncated variable integer")


def _mercator_lonlat(x, y):
    return (x / MERCATOR_GRID * 360 - 180,
            math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / MERCATOR_GRID)))))


def _encode_line(coords):
    integers = [(round(x * DECIMAL_SCALE), round(y * DECIMAL_SCALE)) for x, y in coords]
    if all((x / DECIMAL_SCALE, y / DECIMAL_SCALE) == tuple(point)
           for (x, y), point in zip(integers, coords)):
        codec = 1
    else:
        integers = [(round((x + 180) / 360 * MERCATOR_GRID),
                     round((1 - math.asinh(math.tan(math.radians(y))) / math.pi) * (MERCATOR_GRID / 2)))
                    for x, y in coords]
        if not all(_mercator_lonlat(x, y) == tuple(point) for (x, y), point in zip(integers, coords)):
            return b"\x00" + struct.pack(f"<{len(coords) * 2}d", *(d for xy in coords for d in xy))
        codec = 2
    out = bytearray([codec])
    previous = (0, 0)
    for point in integers:
        for now, old in zip(point, previous):
            delta = now - old
            _varint(out, 2 * delta if delta >= 0 else -2 * delta - 1)
        previous = point
    return out


def _decode_line(raw, limit=MAX_POINTS):
    if not raw:
        raise ValueError("missing road geometry")
    if raw[0] == 0:
        if (len(raw) - 1) // 16 > limit:
            raise ValueError("geometry exceeds the lookup budget")
        return [list(p) for p in struct.iter_unpack("<dd", memoryview(raw)[1:])]
    if raw[0] not in (1, 2):
        raise ValueError("unsupported road geometry codec")
    integers = _varints(memoryview(raw)[1:])
    x = y = 0
    out = []
    for dx, dy in zip(integers, integers, strict=True):
        if len(out) >= limit:
            raise ValueError("geometry exceeds the lookup budget")
        x += -(dx + 1) // 2 if dx & 1 else dx // 2
        y += -(dy + 1) // 2 if dy & 1 else dy // 2
        out.append(list(_mercator_lonlat(x, y)) if raw[0] == 2 else [x / DECIMAL_SCALE, y / DECIMAL_SCALE])
    return out


def write_roads(path, data, snapshot, *, observations=None):
    """Write a new deterministic SQLite archive of prepared roads, unchanged coordinates and optional counts."""
    path = Path(path)
    if path.exists() or path.is_symlink() or not isinstance(snapshot, str) or not snapshot:
        raise ValueError("provide a new road archive path and a snapshot identifier")
    observations = observations or {}
    if any(type(i) is not int or not 0 <= i < len(data.features) for i in observations):
        raise ValueError("observation has no geometry")
    path.touch(exist_ok=False)
    try:
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("PRAGMA foreign_keys = ON")
            db.execute(f"PRAGMA page_size = {PAGE_BYTES}")
            db.execute(f"PRAGMA application_id = {FORMAT_ID}")
            db.execute(f"PRAGMA user_version = {FORMAT_VERSION}")
            db.executescript(_SCHEMA)
            db.execute("INSERT INTO metadata VALUES (?,?)", (data.country, snapshot))
            road_ids = {k: i for i, k in enumerate(sorted(data.roads), 1)}
            db.executemany("INSERT INTO roads VALUES (?,?,?)",
                           ((i, k, _json(data.roads[k])) for k, i in road_ids.items()))
            included = set()
            for i, feature in enumerate(data.features):
                props = dict(feature["properties"])
                props.pop("traffic", None)
                key = props.pop("g", None)
                eligible = key is not None and not props.get("l") and not props.get("t")
                if observations.get(i) and (not eligible or props.get("u")):
                    raise ValueError("observation is not linked to an eligible open road piece")
                if not eligible and not props.get("u"):
                    continue  # setup and the map already ignore confirmed ramps, tunnels, and ungrouped lines
                coords = feature["geometry"]["coordinates"]
                if len(coords) < 2 or len(coords) > MAX_POINTS:
                    raise ValueError("invalid geometry length")
                xs, ys = zip(*coords)
                if not all(math.isfinite(x) and abs(x) <= 540 for x in xs) or not all(
                        math.isfinite(y) and abs(y) <= 90 for y in ys):
                    raise ValueError("invalid coordinates")
                blob = _encode_line(coords)
                db.execute("INSERT INTO pieces VALUES (?,?,?,?)",
                           (i, road_ids[key] if key is not None else None, _encode_props(props), blob))
                included.add(i)
                db.executemany("INSERT INTO observations VALUES (?,?,?,?,?,?)",
                               ((i, o.kind, o.packed(), o.year, o.source, o.method) for o in observations.get(i, ())))
            for (y, x), ids in sorted(data.buckets.items()):
                blob, previous = bytearray(), 0
                for i in ids:
                    if i in included:
                        _varint(blob, i - previous)
                        previous = i
                if blob:
                    db.execute("INSERT INTO spatial VALUES (?,?,?)", (y, x, blob))
    except Exception:
        path.unlink(missing_ok=True)
        raise


def read_roads(path, lat, lon):
    """Read only the nearby pieces, returning the road model used by setup and the map."""
    from app.road_data import ROUTE_CLIP_M

    if not (math.isfinite(lat) and -90 <= lat <= 90 and math.isfinite(lon) and -180 <= lon <= 180):
        raise RoadStoreError("invalid prepared-road lookup point")
    dlat = ROUTE_CLIP_M / M_PER_DEG
    dlon = dlat / max(math.cos(math.radians(lat)), 0.01)
    # At lookup an address and its rounded map center can differ by half a cell
    # of precision. Read whole geometry for one index cell of padding.
    south, north = lat - dlat - BUCKET_DEG, lat + dlat + BUCKET_DEG
    west, east = lon - dlon - BUCKET_DEG, lon + dlon + BUCKET_DEG
    deadline = time.monotonic() + MAX_LOOKUP_SECONDS
    path = Path(path)
    try:
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True, timeout=0)) as db:
            db.execute("PRAGMA trusted_schema = OFF")
            db.set_progress_handler(lambda: int(time.monotonic() > deadline), SQLITE_PROGRESS_OPS)
            if (db.execute("PRAGMA application_id").fetchone() != (FORMAT_ID,)
                    or db.execute("PRAGMA user_version").fetchone() != (FORMAT_VERSION,)):
                raise ValueError("unsupported prepared-road format")
            [metadata] = db.execute("SELECT country,snapshot FROM metadata LIMIT 2").fetchall()
            country, snapshot = metadata
            features, roads, point_count, cell_refs = [], {}, 0, 0
            ids = set()
            for size, blob in db.execute(
                    "SELECT length(pieces),substr(pieces,1,?) FROM spatial "
                    "WHERE y BETWEEN ? AND ? AND x BETWEEN ? AND ?",
                    (MAX_PIECES * 5, *map(RoadFile._cell, (south, north, west, east)))):
                if size != len(blob):
                    raise ValueError("spatial bucket exceeds the lookup budget")
                i = 0
                for delta in _varints(blob):
                    i += delta
                    ids.add(i)
                    if len(ids) > MAX_PIECES or time.monotonic() > deadline:
                        raise ValueError("prepared-road lookup exceeds resource limit")
            ids = sorted(ids)
            for start in range(0, len(ids), QUERY_BATCH):
                batch = ids[start:start+QUERY_BATCH]
                args = ",".join("?" for _ in batch)
                observed = {}
                for p, kind, value, year, source, method in db.execute(
                        f"SELECT piece,kind,value,year,source,method FROM observations WHERE piece IN ({args})", batch):
                    if kind in ACTIVE_METRICS:
                        o = Observation(kind, value, year, source, method)
                        observed.setdefault(p, {})[o.kind] = o.value
                for piece, key, encoded, size, blob, road in db.execute(
                        "SELECT p.id,r.key,p.props,length(p.line),substr(p.line,1,?),r.props "
                        f"FROM pieces p LEFT JOIN roads r ON r.id=p.road WHERE p.id IN ({args}) ORDER BY p.id",
                        (MAX_PIECE_BYTES + 1, *batch)):
                    if size != len(blob) or time.monotonic() > deadline:
                        raise ValueError("prepared-road lookup exceeds resource limit")
                    coords = _decode_line(blob, MAX_POINTS - point_count)
                    if len(coords) < 2:
                        raise ValueError("invalid geometry length")
                    xs, ys = zip(*coords)
                    if not all(math.isfinite(x) and abs(x) <= 540 for x in xs) or not all(
                            math.isfinite(y) and abs(y) <= 90 for y in ys):
                        raise ValueError("invalid road coordinates")
                    cell_refs += ((RoadFile._cell(max(xs)) - RoadFile._cell(min(xs)) + 1) *
                                  (RoadFile._cell(max(ys)) - RoadFile._cell(min(ys)) + 1))
                    if cell_refs > MAX_CELL_REFS:
                        raise ValueError("prepared-road spatial cell budget exceeded")
                    point_count += len(coords)
                    props = _decode_props(encoded)
                    if key is not None:
                        if key not in roads:
                            roads[key] = json.loads(road)
                        props["g"] = key
                    if piece in observed:
                        props["traffic"] = observed[piece]
                    features.append({"type": "Feature", "properties": props, "geometry": {
                        "type": "LineString", "coordinates": coords}})
            if len(features) != len(ids):
                raise ValueError("missing geometry referenced by spatial index")
            return RoadFile(path.name, country, roads, features), snapshot
    except (OSError, sqlite3.Error, ValueError, TypeError, OverflowError, struct.error) as error:
        raise RoadStoreError("invalid or unreadable prepared road archive") from error
