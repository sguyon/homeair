"""Shared CLI/browser lookup contract; all provider answers are synthetic public-place examples."""

import pytest
import requests
from app import place_lookup as lookup


def feature(lat=40.758, lon=-73.9855, **properties):
    return {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [lon, lat]},
        "properties": {
            "countrycode": "US",
            "country": "United States",
            "city": "New York",
            "district": "Manhattan",
            "state": "New York",
            "name": "Times Square",
            "osm_key": "place",
            **properties,
        },
    }


def get_for(features):
    calls = []

    def get(url, params):
        calls.append((url, params))
        return (
            {"timezone": "America/New_York"}
            if url == lookup.TIMEZONE_URL
            else {"features": features}
        )

    return get, calls


def test_forward_preserves_chosen_specificity_and_deduplicates_only_same_place():
    get, calls = get_for(
        [feature(), feature(lat=40.7581), feature(lat=40.8, name="Other square")]
    )
    choices = lookup.suggest("Times Square, New York", get=get)
    assert len(choices) == 2
    assert calls == [
        (lookup.SEARCH_URL, {"q": "Times Square, New York", "limit": 5, "lang": "en"})
    ]
    with pytest.raises(lookup.LookupError, match="Several places"):
        lookup.resolve_address("Times Square, New York", get=get)


def test_numbered_query_requires_matching_number_and_street():
    get, _ = get_for([feature(name="Broadway", osm_key="highway", street="Broadway")])
    with pytest.raises(lookup.LookupError, match="complete address"):
        lookup.resolve_address("1475 Broadway, New York", get=get)
    get, calls = get_for(
        [
            feature(
                name="Building",
                osm_key="building",
                housenumber="1475",
                street="Broadway",
            )
        ]
    )
    place = lookup.resolve_address("1475 Broadway, New York", get=get)
    assert place.name == "Manhattan" and place.country == "US"
    assert "1475" not in place.name
    assert calls[-1][1]["latitude"] == 40.76 and calls[-1][1]["longitude"] == -73.99


def test_device_point_stays_exact_reverse_and_timezone_use_only_rounded_point():
    get, calls = get_for([feature(lat=40.77, lon=-73.98, osm_key="building")])
    place = lookup.resolve_coordinates(40.758123, -73.985789, get=get)
    assert (place.lat, place.lon) == (40.7581, -73.9858)
    assert calls[0] == (
        lookup.REVERSE_URL,
        {"lat": 40.76, "lon": -73.99, "limit": 1, "lang": "en"},
    )
    assert calls[1][1]["latitude"] == 40.76 and calls[1][1]["longitude"] == -73.99


@pytest.mark.parametrize(
    "point", [(True, 1), (float("nan"), 1), (91, 0), (0, float("inf")), (0, -181)]
)
def test_invalid_device_point_never_calls_provider(point):
    def no_get(*args):
        pytest.fail("invalid point reached provider")

    with pytest.raises(lookup.LookupError):
        lookup.resolve_coordinates(*point, get=no_get)


def test_missing_country_or_timezone_is_recoverable_not_a_guess():
    get, _ = get_for([feature(countrycode=None)])
    with pytest.raises(lookup.LookupError):
        lookup.resolve_address("Times Square", get=get)

    def wrong_zone(url, params):
        return (
            {"features": [feature()]}
            if url == lookup.SEARCH_URL
            else {"timezone": "Wrong/Zone"}
        )

    with pytest.raises(lookup.LookupError, match="timezone"):
        lookup.resolve_address("Times Square", get=wrong_zone)


def test_provider_error_never_echoes_url_or_query():
    def down(*args):
        raise requests.ConnectionError("https://provider.test/?q=private-address")

    with pytest.raises(lookup.LookupError) as e:
        lookup.resolve_address("invented-private-address", get=down)
    assert "private-address" not in str(e.value) and "https:" not in str(e.value)
