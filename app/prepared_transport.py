"""The checked, bounded download of one prepared road package."""
import hashlib
import ipaddress
import re
import time
from urllib.parse import urlsplit

import requests
from app import upstream
from app.road_data import CHUNK_BYTES, DEFAULT_ROAD_GET
from app.prepared_area import TILE_COUNT, TileUnavailable

CATALOG_MAX_BYTES = 512_000  # bytes: the small trusted manifest supplied from disk

CONNECT_TIMEOUT_S = 3  # seconds: one attempt at the selected package origin

READ_TIMEOUT_S = 4  # seconds: read timeout for a stalled package connection

DOWNLOAD_BUDGET_S = 15  # seconds: stop at the next chunk once the transfer exceeds this budget

DIGEST = re.compile(r"[a-f0-9]{64}")

COUNTRY = re.compile(r"[A-Z]{2}")

PREPARED_RELEASE_PATH = re.compile(r"/sguyon/homeair/releases/download/data-v(?:[2-9]|[1-9][0-9]+)/"
                                   r"(?:index\.json\.gz|[A-Za-z0-9][A-Za-z0-9._-]{0,90}\.sqlite\.gz)")

GITHUB_ASSET_HOST = "release-assets.githubusercontent.com"

GITHUB_ASSET_PATH = re.compile(r"/github-production-release-asset/[0-9]+/[A-Za-z0-9-]+")

def _base_url(raw):
    parsed = urlsplit(raw)
    if (not parsed.hostname or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or parsed.port == 0):
        raise ValueError("invalid package origin")
    if parsed.scheme != "https":
        if parsed.scheme != "http" or not ipaddress.ip_address(parsed.hostname).is_loopback:
            raise ValueError("insecure package origin")
    return raw.rstrip("/")

def _read(path, limit):
    with path.open("rb") as stream:
        return stream.read(limit + 1)

def _blocks_cover(blocks, tiles):
    # Inclusive XYZ rectangles compress consecutive identical row spans.
    # Test only the requested tiles, never expand a rectangle from the index.
    for block in blocks:
        north, south, west, east = block
        if (not all(type(n) is int and 0 <= n < TILE_COUNT for n in block)
                or north > south or west > east):
            raise ValueError("invalid tile rectangle")
    return all(any(north <= y <= south and west <= x <= east
                   for north, south, west, east in blocks) for x, y in tiles)

def _verified(body, size, digest):
    return len(body) == size and hashlib.sha256(body).hexdigest() == digest

def _github_asset_redirect(origin, location):
    """Allow one signed binary-asset hop for Home Air's versioned GitHub road release."""
    if not isinstance(location, str) or any(ord(char) <= 32 or ord(char) == 127 for char in location):
        return False
    try:
        source, target = urlsplit(origin), urlsplit(location)
    except ValueError:
        return False
    return (source.scheme == "https" and source.netloc == "github.com"
            and PREPARED_RELEASE_PATH.fullmatch(source.path)
            and not (source.query or source.fragment)
            and target.scheme == "https" and target.netloc == GITHUB_ASSET_HOST
            and GITHUB_ASSET_PATH.fullmatch(target.path) and "#" not in location)

class _ArchiveSession(requests.Session):
    def resolve_redirects(self, *_args, **_kwargs):
        # Requests otherwise drains the body to prepare Response.next, even
        # with allow_redirects=False. The only allowed hop is handled below.
        return iter(())

def _download(url, size, digest, get=None):
    if get is None or get is DEFAULT_ROAD_GET:
        with _ArchiveSession() as session:
            session.auth = lambda request: request  # Public assets need no .netrc credentials.
            return _download(url, size, digest, session.get)
    stop = time.monotonic() + DOWNLOAD_BUDGET_S

    def open_file(target):
        return get(target, stream=True, allow_redirects=False, timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
                   headers=upstream.headers({"Accept-Encoding": "identity"}))

    try:
        response = open_file(url)
        if response.status_code == 302:
            try:
                location = response.headers.get("Location")
            finally:
                response.close()
            if time.monotonic() > stop or not _github_asset_redirect(url, location):
                raise TileUnavailable("the road package host didn't supply the selected file")
            response = open_file(location)
        try:
            if response.status_code != 200:
                raise TileUnavailable("the road package host didn't supply the selected file")
            data = bytearray()
            for chunk in response.iter_content(CHUNK_BYTES):
                if time.monotonic() > stop or len(data) + len(chunk) > size:
                    raise TileUnavailable("the road package transfer exceeded its budget")
                data.extend(chunk)
        finally:
            response.close()
    except requests.RequestException:
        raise TileUnavailable("the road package host didn't answer") from None
    if not _verified(data, size, digest):
        raise TileUnavailable("the downloaded road package didn't match its checksum")
    return bytes(data)
