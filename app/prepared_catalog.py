"""Select and check one prepared road database for local setup."""
from functools import lru_cache
import gzip
import io
import json
import re
import zlib

from app.config import PLACE_DECIMALS
from app.road_data import _core_area, _longitude, _make, _write
from app.prepared_transport import CATALOG_MAX_BYTES, COUNTRY, DIGEST, _base_url, _blocks_cover, _download, _read, _verified
from app.prepared_area import Area, AreaOutsideCoverage, MAX_PACKED, TileUnavailable, plan_area

FORMAT = "prepared-roads"
ARCHIVE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,90}\.sqlite")
RELEASE_VERSION = 2
RELEASES = {
    2: ("https://github.com/sguyon/homeair/releases/download/data-v2",
        151591, "35e119a6297ee238595b4102b92a786f888ff437700c0e799f660cedd3a1c17e"),
}
SAVED_PACKAGE = re.compile(r"data-v(2)--([A-Za-z0-9][A-Za-z0-9._-]{0,90}\.sqlite)")
MAX_DATABASE_BYTES = 32_000_000  # bytes: cap expanded pages before any database is written
EMPTY = object()


def document(path):
    """Return a trusted local prepared catalog or None if it is not a prepared index."""
    try:
        raw = _read(path, CATALOG_MAX_BYTES)
        if len(raw) > CATALOG_MAX_BYTES:
            raise ValueError("catalog is over the byte limit")
        if raw.startswith(b"\x1f\x8b"):
            raw = _unpack(raw, CATALOG_MAX_BYTES)
        doc = json.loads(raw)
        return doc if isinstance(doc, dict) and doc.get("format") == FORMAT else None
    except (OSError, ValueError, EOFError, zlib.error):
        if str(path).endswith(".gz"):
            raise TileUnavailable("the prepared road index can't be read") from None
        return None


def _unpack(data, limit):
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("prepared road data exceed the expanded byte limit")
    return raw


def _boxes(value, place):
    if not isinstance(value, list) or not value or not all(
            isinstance(b, list) and len(b) == 4 and all(type(n) in (int, float) for n in b)
            and -180 <= b[0] < b[2] <= 180 and -90 <= b[1] < b[3] <= 90 for b in value):
        raise ValueError("invalid road coverage boxes")
    return any(_core_area(b, *place) is not None for b in value)


def select(doc, place, country):
    """The catalog orders packages by priority. Each must prove its complete lookup area."""
    try:
        if doc["format"] != FORMAT or type(doc["version"]) is not int or doc["version"] != 1:
            raise ValueError("unknown prepared road catalog version")
        base = _base_url(doc["base"])
        if not isinstance(doc["files"], list):
            raise ValueError("invalid prepared road catalog records")
        area = Area((round(place[0], PLACE_DECIMALS), _longitude(round(place[1], PLACE_DECIMALS))), ())
        window, selected, used_names = None, None, set()
        for item in doc["files"]:
            name, scopes = item["file"], item["countries"]
            if (not ARCHIVE_NAME.fullmatch(name) or name in used_names or not isinstance(scopes, list) or not scopes
                    or not all(COUNTRY.fullmatch(c) for c in scopes) or ("boxes" in item) == ("blocks" in item)):
                raise ValueError("invalid prepared package scope")
            used_names.add(name)
            for entry, limit in [(item, MAX_DATABASE_BYTES), (item["wire"], MAX_PACKED)]:
                if (type(entry["bytes"]) is not int or not 0 < entry["bytes"] <= limit
                        or not DIGEST.fullmatch(entry["sha256"])):
                    raise ValueError("invalid prepared package checksum or size")
            included = country in scopes
            if "boxes" in item:
                covers = _boxes(item["boxes"], place)
            else:
                if not isinstance(item["blocks"], list) or not item["blocks"]:
                    raise ValueError("invalid prepared package coverage")
                if included and window is None:
                    try:
                        window = plan_area(*place, wide_pilot=True).tiles
                    except AreaOutsideCoverage:
                        window = ()
                tiles = window if included else ()
                covers = _blocks_cover(item["blocks"], tiles) and bool(tiles)
            if selected is None and included and covers:
                selected = item
        empty = doc.get("empty", {})
        if selected is None and country in empty and _boxes(empty[country], place):
            selected = EMPTY
        return area, base, selected
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise TileUnavailable("the prepared road index can't be read") from None


def archive_for(doc, folder, place, country, get):
    area, base, item = select(doc, place, country)
    if item is None or item is EMPTY:
        return item, area
    return ensure_archive(base, folder, item, get), area


def ensure_archive(base, folder, item, get):
    cache = folder / "prepared-archives"
    path = cache / (item["sha256"] + ".sqlite")
    try:
        if path.is_file() and not path.is_symlink() and _verified(_read(path, item["bytes"]), item["bytes"], item["sha256"]):
            return path
        packed = _download(f"{base}/{item['file']}.gz", item["wire"]["bytes"], item["wire"]["sha256"], get)
        raw = _unpack(packed, item["bytes"])
        if not _verified(raw, item["bytes"], item["sha256"]):
            raise ValueError("prepared database checksum differs")
        _make(folder)
        _make(cache)
        _write(path, raw)
        return path
    except (OSError, EOFError, ValueError, zlib.error):
        raise TileUnavailable("the prepared road package couldn't be saved or checked") from None


def release_document(folder, version, get=None, *, offline=False):
    """Read this app's pinned release index. An offline read never fetches anything."""
    try:
        base, size, digest = RELEASES[version]
        index = folder / f"prepared-index-v{version}.json.gz"
        raw = _read(index, size) if index.is_file() and not index.is_symlink() else b""
        if not _verified(raw, size, digest):
            if offline:
                return None
            raw = _download(f"{base}/index.json.gz", size, digest, get)
            _make(folder)
            _write(index, raw)
        doc = json.loads(_unpack(raw, CATALOG_MAX_BYTES))
        if doc.get("base") != base or doc.get("format") != FORMAT or doc.get("version") != 1:
            raise ValueError("unexpected release catalog")
        return doc
    except (OSError, EOFError, ValueError, zlib.error, KeyError):
        raise TileUnavailable("the road data release index couldn't be read") from None


def saved_name(version, item):
    return f"data-v{version}--{item['file']}"


@lru_cache(maxsize=4)
def _checked_archive(path, stamp, size, digest):
    return _verified(_read(path, size), size, digest)


def saved_archive(folder, name, get=None, *, offline=False):
    """Use the exact release and package saved at setup, even when the current catalog changes."""
    match = SAVED_PACKAGE.fullmatch(name)
    if match is None:
        return None
    version, archive = match.groups()
    doc = release_document(folder, int(version), get, offline=offline)
    item = next((entry for entry in doc["files"] if entry["file"] == archive), None) if doc else None
    if item is None:
        return None
    if not offline:
        return ensure_archive(doc["base"], folder, item, get)
    path = folder / "prepared-archives" / (item["sha256"] + ".sqlite")
    if not path.is_file() or path.is_symlink():
        return None
    try:
        st = path.stat()
        stamp = st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size
        if _checked_archive(path, stamp, item["bytes"], item["sha256"]):
            return path
    except OSError:
        pass
    return None
