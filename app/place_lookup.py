"""One bounded Photon lookup for CLI and browser setup. No household or credential inputs.

Search text is intentionally sent as entered. Device reverse/timezone requests use the
rounded public point; the exact device point is retained only in the returned local value.
"""

from dataclasses import dataclass, replace
import json
import math
import re
import time
import unicodedata
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import requests

from app.config import PLACE_DECIMALS
from app.roads import haversine_m
from app import upstream

PHOTON_ORIGIN = "https://photon.komoot.io"
SEARCH_URL = PHOTON_ORIGIN + "/api/"
REVERSE_URL = PHOTON_ORIGIN + "/reverse"
TIMEZONE_URL = "https://api.open-meteo.com/v1/forecast"
QUERY_MAX_CHARS = 300
AUTOCOMPLETE_MIN_CHARS = 3
AUTOCOMPLETE_PAUSE_MS = 350
GEOCODER_MIN_INTERVAL_MS = 1000
SUGGESTION_LIMIT = 5
GEOCODER_CONNECT_SECONDS = 3
GEOCODER_READ_SECONDS = 7
GEOCODER_BODY_MAX_BYTES = 262144
CANDIDATE_TTL_SECONDS = 600
GEOCODER_SAME_SITE_M = 150  # metres: only matching named identities may collapse
EXACT_DECIMALS = 4  # local coordinate precision, about ten metres
NORTHEAST = {
    "CT": "Connecticut",
    "ME": "Maine",
    "MA": "Massachusetts",
    "NH": "New Hampshire",
    "RI": "Rhode Island",
    "VT": "Vermont",
    "NY": "New York",
    "NJ": "New Jersey",
    "PA": "Pennsylvania",
}


class LookupError(ValueError):
    """A sanitized recovery message, never an upstream URL/body/query."""


@dataclass
class ResolvedPlace:
    lat: float
    lon: float
    name: str | None
    found_by: str
    words: str
    country: str | None = None
    state: str | None = None
    zip: str | None = None
    region: str | None = None
    timezone: str | None = None


@dataclass(frozen=True)
class PlaceCandidate:
    place: ResolvedPlace
    label: str
    house_number: str
    street: str
    identity: tuple


def http_get_json(url, params):
    """Fixed recipients only, no redirects, bounded streamed body and transfer time."""
    if url not in (SEARCH_URL, REVERSE_URL, TIMEZONE_URL):
        raise LookupError("Unknown location service.")
    deadline = time.monotonic() + GEOCODER_CONNECT_SECONDS + GEOCODER_READ_SECONDS
    try:
        response = requests.get(
            url,
            params=params,
            headers=upstream.headers(),
            stream=True,
            allow_redirects=False,
            timeout=(GEOCODER_CONNECT_SECONDS, GEOCODER_READ_SECONDS),
        )
        try:
            if response.status_code != 200:
                raise ValueError("Location service did not answer")
            body = bytearray()
            for chunk in response.iter_content(16384):
                body.extend(chunk)
                if len(body) > GEOCODER_BODY_MAX_BYTES or time.monotonic() > deadline:
                    raise ValueError("Location response exceeded its budget")
            return json.loads(body)
        finally:
            response.close()
    except (requests.RequestException, ValueError, UnicodeError):
        raise LookupError(
            "The location service did not answer. Try again or use a nearby landmark."
        ) from None


def _text(value):
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:QUERY_MAX_CHARS]


def _normalized(value):
    return re.sub(
        r"[^\w]+", " ", unicodedata.normalize("NFKC", _text(value)).casefold()
    ).strip()


def query_text(value):
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value) > QUERY_MAX_CHARS
        or any(ord(c) < 32 for c in value)
    ):
        raise LookupError("Enter an address, neighborhood or landmark with its city.")
    return value.strip()


def coordinates(lat, lon):
    if (
        type(lat) not in (int, float)
        or type(lon) not in (int, float)
        or not math.isfinite(lat)
        or not math.isfinite(lon)
        or not -90 <= lat <= 90
        or not -180 <= lon <= 180
    ):
        raise LookupError(
            "The location is invalid. Search for an address or landmark instead."
        )
    return round(lat, EXACT_DECIMALS), round(lon, EXACT_DECIMALS)


def zip5(code):
    match = re.fullmatch(r"(\d{5})(?:-\d{4})?", _text(code))
    return match[1] if match else None


def _candidate(feature):
    try:
        geometry, p = feature["geometry"], feature["properties"]
        if (
            geometry["type"] != "Point"
            or len(geometry["coordinates"]) != 2
            or not isinstance(p, dict)
        ):
            return None
        lat, lon = coordinates(geometry["coordinates"][1], geometry["coordinates"][0])
        country = _text(p.get("countrycode")).upper()
        if not re.fullmatch("[A-Z]{2}", country):
            return None
        city = _text(p.get("city"))
        district = _text(p.get("district")) or _text(p.get("locality"))
        named_area = (
            _text(p.get("name")) if p.get("osm_key") in ("place", "boundary") else ""
        )
        area = named_area or district or city or _text(p.get("county"))
        if not area:
            return None
        state = _text(p.get("state"))
        if country == "US":
            state = next(
                (k for k, v in NORTHEAST.items() if state.casefold() == v.casefold()),
                state,
            )
        house, street = _text(p.get("housenumber")), _text(p.get("street"))
        title = (
            " ".join(v for v in (house, street) if v) or _text(p.get("name")) or area
        )
        parts = []
        for word in (title, district, city, _text(p.get("state")), country):
            if word and word.casefold() not in [w.casefold() for w in parts]:
                parts.append(word)
        place = ResolvedPlace(
            lat,
            lon,
            area,
            "Photon",
            ", ".join(w for w in (area, city, _text(p.get("state")), country) if w),
            country,
            state or None,
            zip5(p.get("postcode")) if country == "US" else None,
            city or None,
            _text(p.get("timezone")) or None,
        )
        identity = tuple(
            _normalized(w)
            for w in (
                ("address", house, street, city, country)
                if house
                else ("place", title, city, country)
            )
        )
        return PlaceCandidate(
            place, ", ".join(parts)[:QUERY_MAX_CHARS], house, street, identity
        )
    except (KeyError, TypeError, ValueError, IndexError):
        return None


def _request(url, params, get):
    try:
        return (get or http_get_json)(url, params)
    except (requests.RequestException, ValueError, UnicodeError):
        raise LookupError(
            "The location service did not answer. Try again or use a nearby landmark."
        ) from None


def _choices(doc):
    out = []
    if not isinstance(doc, dict) or not isinstance(doc.get("features"), list):
        return out
    for feature in doc["features"][:SUGGESTION_LIMIT]:
        candidate = _candidate(feature)
        if candidate and not any(
            candidate.identity == c.identity
            and haversine_m(
                candidate.place.lat, candidate.place.lon, c.place.lat, c.place.lon
            )
            <= GEOCODER_SAME_SITE_M
            for c in out
        ):
            out.append(candidate)
    return out


def _address_choices(choices, text):
    number = re.match(r"^(\d+[A-Za-z]?)\s+", text)
    if not number:
        return choices
    directions = {"w": "west", "e": "east", "n": "north", "s": "south"}

    def words(value):
        return {
            directions.get(w, w)
            for w in _normalized(value).split()
            if w not in ("street", "st", "avenue", "ave", "road", "rd")
        }

    wanted = words(text)
    return [
        choice
        for choice in choices
        if _normalized(choice.house_number) == number[1].casefold()
        and words(choice.street)
        and words(choice.street) <= wanted
    ]


def suggest(text, get=None):
    text = query_text(text)
    if len(text) < AUTOCOMPLETE_MIN_CHARS:
        return []
    return _address_choices(
        _choices(
            _request(
                SEARCH_URL, {"q": text, "limit": SUGGESTION_LIMIT, "lang": "en"}, get
            )
        ),
        text,
    )


def timezone_at(lat, lon, get=None):
    doc = _request(
        TIMEZONE_URL,
        {
            "latitude": round(lat, PLACE_DECIMALS),
            "longitude": round(lon, PLACE_DECIMALS),
            "timezone": "auto",
            "forecast_days": 1,
        },
        get,
    )
    zone = doc.get("timezone") if isinstance(doc, dict) else None
    try:
        ZoneInfo(zone)
    except (TypeError, ValueError, ZoneInfoNotFoundError):
        raise LookupError(
            "The timezone could not be found. Try the location again."
        ) from None
    return zone


def finish(candidate, get=None, *, timezone=True):
    place = replace(candidate.place)
    if timezone:
        try:
            ZoneInfo(place.timezone)
        except (TypeError, ValueError, ZoneInfoNotFoundError):
            place.timezone = timezone_at(place.lat, place.lon, get)
    return place


def resolve_address(text, get=None, *, timezone=True):
    text = query_text(text)
    choices = _choices(
        _request(SEARCH_URL, {"q": text, "limit": SUGGESTION_LIMIT, "lang": "en"}, get)
    )
    choices = _address_choices(choices, text)
    if not choices and re.match(r"^\d+[A-Za-z]?\s+", text):
        raise LookupError(
            "The complete address could not be matched. Refine the address or choose a landmark."
        )
    if not choices:
        raise LookupError(
            "Couldn't find that address. Try a nearby landmark with its city."
        )
    if len(choices) > 1:
        raise LookupError(
            "Several places match. Choose a suggestion or add the city and state. "
            + "; ".join(c.place.words for c in choices[:SUGGESTION_LIMIT])
        )
    return finish(choices[0], get, timezone=timezone)


def resolve_coordinates(lat, lon, get=None, *, timezone=True):
    lat, lon = coordinates(lat, lon)
    choices = _choices(
        _request(
            REVERSE_URL,
            {
                "lat": round(lat, PLACE_DECIMALS),
                "lon": round(lon, PLACE_DECIMALS),
                "limit": 1,
                "lang": "en",
            },
            get,
        )
    )
    if not choices:
        raise LookupError(
            "The area could not be found. Search for an address or landmark instead."
        )
    place = finish(choices[0], get, timezone=False)
    place.lat, place.lon = lat, lon
    place.found_by = "Photon, from your coordinates"
    if timezone:
        place.timezone = timezone_at(lat, lon, get)
    return place
