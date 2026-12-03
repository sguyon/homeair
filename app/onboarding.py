"""Small local setup state and public projections. Saved config remains authoritative.

No HTTP or app globals: routes supply the home, capability and monitor snapshots.
The progress file never contains a location, credential or monitor identity.
"""

import json
import math
import os
import re
import tempfile
import tomllib
from pathlib import Path
from app import roads
from app import publicmap
from app import phrases

from app.config import APPLIANCES, PROFILES, ConfigError, monitor_name, public_view, set_keys, set_monitor_keys
from app.place_lookup import EXACT_DECIMALS

PROGRESS_NAME = "onboarding-state.json"
STEPS = ("location", "profiles", "monitors")
PROGRESS_MAX_BYTES = 2048  # bytes: four workflow fields only


def read_progress(path):
    try:
        with Path(path).open("rb") as stream:
            raw = stream.read(PROGRESS_MAX_BYTES + 1)
        if len(raw) > PROGRESS_MAX_BYTES:
            return {}
        return _progress(json.loads(raw))
    except (OSError, ValueError, TypeError):
        return {}


def _progress(value):
    if not isinstance(value, dict):
        return {}
    out = {}
    if value.get("last_step") in STEPS:
        out["last_step"] = value["last_step"]
    for key in ("profiles_answered", "finished"):
        if isinstance(value.get(key), bool):
            out[key] = value[key]
    if isinstance(value.get("skipped"), list):
        out["skipped"] = [step for step in STEPS if step in value["skipped"]]
    return out


def write_progress(path, changes):
    """Allowlisted, owner-only, atomic metadata. Its failure never undoes settings."""
    path = Path(path)
    if path.is_symlink():
        raise OSError("Unsafe progress target")
    out = _progress({**read_progress(path), **changes})
    fd, name = tempfile.mkstemp(prefix=".onboarding-", dir=path.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(out, stream, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def home_patch(text, selection):
    """The entire profile/equipment answer, including an explicit empty selection."""
    people, equipment = selection.get("profiles"), selection.get("appliances")
    if (
        not isinstance(people, list)
        or not all(isinstance(p, str) and p in PROFILES for p in people)
        or not isinstance(equipment, list)
        or not all(isinstance(p, str) and p in APPLIANCES for p in equipment)
    ):
        raise ConfigError("Choose only the profiles and equipment shown in the form.")
    text = set_keys(text, "profiles", {key: key in people for key in PROFILES})
    stove = selection.get('stove')
    if stove is not None and stove != 'gas':
        raise ConfigError('Choose only the equipment shown in the form.')
    return set_keys(
        text, "home", {"appliances": [key for key in APPLIANCES if key in equipment], 'stove': stove}
    )


class MonitorSelectionError(ValueError):
    """A valid device that cannot replace the home's existing monitor selection."""


def monitor_patch(text, found, *, outdoor_source=None, matched_cloud_id=None):
    """Add a validated local monitor, preserving the other kind and all unrelated settings.

    Stable serial/account selections are never silently replaced. A legacy name-only
    setting has no selected identity yet, so its room name is retained when identified.
    """
    from app import config
    from app import localnet

    kind = localnet.kind_of(found.model)
    if kind not in config.MONITOR_KINDS or not config.SERIAL_RE.fullmatch(found.serial):
        raise ConfigError('Choose a supported AirGradient monitor.')
    cfg = config.load_config({'CONFIG_TOML': text})
    other = 'outdoor' if kind == 'indoor' else 'indoor'
    if getattr(cfg.place, other + '_serial') == found.serial:
        raise MonitorSelectionError('This monitor is already selected as the other monitor type. Your settings are kept.')
    serial = getattr(cfg.place, kind + '_serial')
    mid = getattr(cfg.place, kind + '_id')
    verified_cloud = mid is not None and mid == matched_cloud_id
    if serial != found.serial and (serial is not None or (mid is not None and not verified_cloud)):
        raise MonitorSelectionError(f'An {kind} monitor is already selected. Your settings are kept.')
    host = getattr(cfg.place, kind + '_host')
    if host:
        address, port = config.split_host(host)
        if (address, port or localnet.MANUAL_PORT) != (found.address, found.port):
            raise MonitorSelectionError('This monitor uses a fixed home-server address. Update that address before reconnecting.')
    if serial != found.serial:
        text = config.set_monitor_keys(text, {kind: {
            kind: getattr(cfg.place, kind) or phrases.PLACE_DEFAULTS[kind],
            kind + '_serial': found.serial,
            kind + '_id': mid if verified_cloud else None,
            kind + '_host': None,
        }})
    if (kind == 'indoor' and cfg.place.lat is not None and cfg.place.outdoor is None
            and cfg.outdoor_from is None):
        text = set_keys(text, 'sources', {'outdoor_from': outdoor_source if outdoor_source is not None else 'area'})
    return text


def public_state(cfg, progress, monitor_rows, capabilities):
    """One explicit browser contract; no path, serial, raw config or exact point."""
    view = public_view(cfg)
    road_rows = [{**row, "reason": road_reason(road), "illustration": road_illustration(road)}
                 for row, road in zip(view["roads"], cfg.roads)]
    return {
        "place": view["place"],
        "profiles": view["profiles"],
        "appliances": list(cfg.appliances),
        "stove": cfg.stove,
        "profile_choices": view['profile_choices'],
        "temp_unit": cfg.temp_unit,
        "roads": road_rows,
        "distance_rings_m": [roads.PRIMARY_MAX_M, roads.REACH_M, roads.FIND_M],
        "limits": view["limits"],
        "progress": _progress(progress),
        "monitors": monitor_rows,
        "capabilities": capabilities,
        "steps": {
            "location": cfg.place.lat is not None,
            "profiles": progress.get("profiles_answered", False) or any(cfg.profiles.values()),
            "monitors": bool(monitor_rows),
        },
    }


def road_reason(road):
    """Explain the actual automatic choice without mislabelling a manual switch."""
    included = road.selection in ("near_highway", "near_main_road", "calm_highway")
    if road.selection is None:
        return 'Your settings include this road in exhaust estimates.' if road.on else 'Reference only.'
    if road.on != included:
        return 'Your settings include this road in exhaust estimates.' if road.on else 'Turned off in your settings.'
    return {
        'near_highway': 'Highway used for exhaust estimates.',
        'near_main_road': 'Main road used for exhaust estimates.',
        'calm_highway': 'Highway used before sunrise in calm air.',
        'outside_main_range': f'Outside the {roads.PRIMARY_MAX_M} m range for main-road estimates.',
        'road_limit': f'Reference only: {roads.ROADS_MAX} other roads had priority.',
    }[road.selection]


def road_illustration(road):
    """Project a supported example condition, without sharing the saved wind arcs."""
    if not road.on:
        return None
    if road.selection != "calm_highway" and road.toward:
        return {"mode": "day", "reach_m": roads.REACH_M}
    if road.toward_calm:
        return {"mode": "calm", "reach_m": roads.CALM_REACH_M}
    return None


def monitor_rows(cfg, rows):
    """Selected monitor evidence only: no credential, serial, host or unrelated account row."""
    out = []
    for kind in ('indoor', 'outdoor'):
        name = getattr(cfg.place, kind)
        if name is None:
            continue
        mid = getattr(cfg.place, kind + '_id')
        candidates = [row for row in rows if isinstance(row, dict) and row.get('locationType') == kind
                      and (mid is None or row.get('locationId') == mid)]
        row = candidates[0] if len(candidates) == 1 else {}
        def pick(*keys, nonnegative=True):
            return next((row[key] for key in keys if type(row.get(key)) in (int, float) and math.isfinite(row[key]) and (not nonnegative or row[key] >= 0)), None)
        co2, pm, temp = pick('rco2_corrected', 'rco2'), pick('pm02_corrected', 'pm02'), pick('atmp', 'atmp_corrected', nonnegative=False)
        metric = ({'key':'co2','value':co2,'unit':'ppm'} if kind == 'indoor' and co2 is not None else
                  {'key':'pm','value':pm,'unit':'µg/m³'} if pm is not None else
                  {'key':'temp','value':temp,'unit':'°C'} if temp is not None else None)
        model = publicmap.plain_text(str(row.get('model') or ''))[:80]
        display_name = f'{kind.capitalize()} monitor' if name == phrases.PLACE_DEFAULTS[kind] else name
        out.append({'kind':kind, 'name':display_name, 'model':model, 'id':mid,
                    'detected':row.get('via') == 'local' and not row.get('stale') and not row.get('offline'),
                    'local_configured':bool(getattr(cfg.place, kind + '_serial')),
                    'via':row.get('via'), 'timestamp':row.get('timestamp'),
                    'stale':bool(row.get('stale')), 'offline':bool(row.get('offline')), 'metric':metric})
    return out


# Suggestions are short-lived and browser-bound, not household persistence.
# Keep no cross-browser query cache; a new query replaces that browser's old choices.
MAX_CANDIDATES = 160  # 32 remembered browsers × five displayed choices


class Candidates:
    def __init__(self):
        import threading

        self.entries = {}
        self.lock = threading.Lock()

    def put(self, browser, choices):
        import secrets
        import time
        from app.place_lookup import CANDIDATE_TTL_SECONDS

        with self.lock:
            now = time.monotonic()
            self.entries = {
                key: item
                for key, item in self.entries.items()
                if item[0] != browser and item[1] > now
            }
            shown = []
            for choice in choices:
                if len(self.entries) >= MAX_CANDIDATES:
                    break
                key = secrets.token_urlsafe(24)
                self.entries[key] = (browser, now + CANDIDATE_TTL_SECONDS, choice)
                shown.append({"id": key, "label": choice.label})
            return shown

    def get(self, key, browser, label=None):
        import time

        if not isinstance(key, str):
            return None
        with self.lock:
            item = self.entries.get(key)
            if item is None or item[0] != browser or item[1] <= time.monotonic():
                return None
            if label is not None and label != item[2].label:
                return None
            return item[2]


def place_table(raw):
    """A missing table can be added. A different TOML type cannot become a location."""
    saved = raw.get("place", {})
    if not isinstance(saved, dict):
        raise ConfigError("config.toml: place must be a [place] table.")
    return saved


def _location_moved(old, place):
    """Compare local exact points, never the rounded runtime projection."""
    previous = tuple(round(old[key], EXACT_DECIMALS) for key in ('lat','lon')) if all(type(old.get(key)) in (int,float) for key in ('lat','lon')) else None
    point = tuple(round(value, EXACT_DECIMALS) for value in (place.lat,place.lon))
    return previous != point or bool(old.get('country') and old['country'] != place.country)


def _indoor_only(place):
    return monitor_name(place, "indoor") is not None and monitor_name(place, "outdoor") is None


def needs_outdoor_source(text, place):
    """First place or move for an indoor-only home; keep a same-place explicit source."""
    raw = tomllib.loads(text)
    old = place_table(raw)
    return bool(_indoor_only(old) and
                (_location_moved(old, place) or not (raw.get('sources') or {}).get('outdoor_from')))


def location_patch(text, place, outdoor_source=None):
    """A new confirmed place, keeping household/monitors and removing old location-derived facts."""
    raw = tomllib.loads(text)
    old = place_table(raw)
    moved = _location_moved(old, place)
    if moved:
        # Roads and seasonal tables describe the old location, including manually supplied ones.
        lines, skip = [], False
        for line in text.splitlines(keepends=True):
            if re.fullmatch(r"\s*\[\[?[\w.-]+\]\]?\s*(?:#.*)?\n?", line):
                skip = line.split("#", 1)[0].strip() in (
                    "[road]",
                    "[[roads]]",
                    "[[pollen_seasons]]",
                )
            if not skip:
                lines.append(line)
        text = "".join(lines)
    values = {
        "name": place.name,
        "lat": place.lat,
        "lon": place.lon,
        "timezone": place.timezone,
        "country": place.country,
    }
    if place.country == "US" and place.zip:
        values["pollen_zip"] = place.zip
    if place.region:
        values["region"] = place.region
    text = set_monitor_keys(
        text,
        {"place": {key: None for key in ("pollen_zip", "region") if key not in values}},
    )
    text = set_keys(text, "place", values)
    sources = raw.get("sources") or {}
    indoor_only = _indoor_only(old)
    if moved and isinstance(sources.get("outdoor_from"), int):
        text = set_keys(
            text,
            "sources",
            {
                "outdoor_from": "area"
                if indoor_only
                else None
            },
        )
    elif indoor_only and not sources.get("outdoor_from"):
        text = set_keys(text, "sources", {"outdoor_from": "area"})
    if outdoor_source is not None:
        text = set_keys(text, 'sources', {'outdoor_from':outdoor_source})
    if place.country != "US":
        text = set_keys(text, "sources", {"smoke": False})
    if "temp_unit" not in (raw.get("home") or {}):
        text = set_keys(
            text, "home", {"temp_unit": "F" if place.country == "US" else "C"}
        )
    return text
