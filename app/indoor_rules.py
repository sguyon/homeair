"""Fresh indoor observations and the optional temperature/particle actions.

No network, clock or mutable app state. The caller passes one row's values,
identity and source together; estimates are never eligible outdoor observations.
"""

import math
from datetime import datetime, timedelta
from app import profile_rules

RULE_READING_MAX_AGE = timedelta(
    minutes=10
)  # product cutoff: two normal five-minute cloud intervals


def number(value, nonnegative=False):
    return (
        type(value) in (int, float)
        and math.isfinite(value)
        and (not nonnegative or value >= 0)
    )


def fresh(observation, now, expected_id=None):
    if not isinstance(observation, dict) or observation.get("via") not in (
        "local",
        "cloud",
        "public",
    ):
        return False
    if (
        observation.get("stale")
        or observation.get("offline")
        or observation.get("id") is None
    ):
        return False
    if expected_id is not None and observation["id"] != expected_id:
        return False
    try:
        at = datetime.fromisoformat(str(observation["at"]).replace("Z", "+00:00"))
        return (
            at.tzinfo is not None and timedelta(0) <= now - at <= RULE_READING_MAX_AGE
        )
    except (ValueError, KeyError, TypeError):
        return False


def temperature_text(value, cfg):
    return f"{value * 9 / 5 + 32:.0f}°F" if cfg.temp_unit == "F" else f"{value:g}°C"


def evaluate(cfg, indoor, outdoor, now, window_veto=None):
    limits = profile_rules.values(profile_rules.household_limits(cfg))
    people = cfg.profiles if cfg else {}
    thermal, particles = (
        people.get("over65", False),
        people.get("asthma", False) or bool(cfg and cfg.stove == "gas"),
    )
    inside = bool(cfg and cfg.place.indoor and fresh(indoor, now, cfg.place.indoor_id))
    temp = indoor.get("temp") if inside and number(indoor.get("temp")) else None
    pm = indoor.get("pm") if inside and number(indoor.get("pm"), True) else None
    state = (
        "cold"
        if temp is not None and temp < limits["room_temp_min"]
        else "warm"
        if temp is not None and temp > limits["room_temp_max"]
        else None
    )
    missing = (["indoor_temp"] if thermal and temp is None else []) + (
        ["indoor_pm"] if particles and pm is None else []
    )
    outside_id = (
        cfg.place.outdoor_id
        if cfg and cfg.place.outdoor
        else cfg.outdoor_from
        if cfg and isinstance(cfg.outdoor_from, int)
        else None
    )
    measured_outside = bool(
        cfg
        and (cfg.place.outdoor or isinstance(cfg.outdoor_from, int))
        and fresh(outdoor, now, outside_id)
    )
    out_pm = (
        outdoor.get("pm")
        if measured_outside and number(outdoor.get("pm"), True)
        else None
    )
    out_temp = (
        outdoor.get("temp")
        if measured_outside and number(outdoor.get("temp"))
        else None
    )
    clean = out_pm is not None and out_pm <= limits["pm"] and not window_veto
    cooler = temp is not None and out_temp is not None and out_temp < temp
    items = []
    if thermal and state:
        line = limits["room_temp_min" if state == "cold" else "room_temp_max"]
        why = f"The indoor monitor reads {temperature_text(temp, cfg)}, {'below' if state == 'cold' else 'above'} the {temperature_text(line, cfg)} room limit."
        if state == "cold":
            if cfg.stove == "gas":
                why += " Do not use the gas stove for heating."
        elif clean and cooler:
            why += " The measured outdoor air is cooler and within the particle limit."
        elif window_veto:
            reason = {'rain':'Rain', 'traffic':'Nearby traffic exhaust', 'smoke':'Outdoor smoke',
                      'pollen':'Pollen at your line', 'particles':'Outdoor particles above your line'}.get(window_veto, 'Outdoor conditions')
            why += f" {reason} limits airing. Use cooling if available; otherwise use a cooler indoor place."
        elif out_pm is not None and out_pm > limits["pm"]:
            why += " Reduce exposure to outdoor smoke, particles or pollen while cooling the room. Use cooling if available; otherwise use a cooler indoor place with cleaner air."
        else:
            why += " Use cooling if available; otherwise use a cooler indoor place. Current outdoor readings do not confirm that opening a window will help."
        value = temp * 9 / 5 + 32 if cfg.temp_unit == "F" else temp
        items.append(
            {
                "id": "indoor_temp",
                "score": 1 + abs(temp - line) / max(abs(line), 1),
                "forecast": False,
                "label": "Temperature inside",
                "key": "in",
                "num": f"{value:g}",
                "unit": "°" + cfg.temp_unit,
                "ctx": "Room too cold" if state == "cold" else "Room too warm",
                "facts": {
                    "temperature_c": temp,
                    "limit": line,
                    "state": state,
                    "at": indoor["at"],
                },
                "action": {
                    "text": "Warm the room" if state == "cold" else "Cool the room",
                    "when": "now",
                    "when_end": None,
                },
                "why": why,
                "airing": state == "warm" and clean and cooler,
                "airing_text": "Opening a window can help cool the room.",
            }
        )
    if particles and pm is not None and pm > limits["pm"]:
        why = f"Indoor PM2.5 is {pm:g} µg/m³, above the {limits['pm']:g} line. Reduce indoor particle sources."
        if cfg.stove == "gas":
            why += " Cooking is one possible source. If cooking, reduce smoke and use an outdoor-vented range hood if available."
        can_air = (
            clean
            and out_pm < pm
            and (not thermal or temp is not None and (state != "warm" or cooler))
        )
        airing_text = (
            "Air briefly, then close the window and warm the room."
            if thermal and state == "cold"
            else "The measured outdoor air is cleaner and within the particle limit; a short airing can help."
        )
        items.append(
            {
                "id": "indoor_pm",
                "score": profile_rules.upper_line_score(pm, limits["pm"]),
                "forecast": False,
                "label": "PM2.5 inside",
                "key": "in",
                "num": f"{pm:g}",
                "unit": "µg/m³",
                "ctx": f"Over the {limits['pm']:g} line",
                "facts": {
                    "pm": pm,
                    "limit": limits["pm"],
                    "at": indoor["at"],
                    "possible_cooking": cfg.stove == "gas",
                },
                "action": {
                    "text": "Reduce indoor particle sources",
                    "when": "now",
                    "when_end": None,
                },
                "why": why,
                "airing": can_air,
                "airing_text": airing_text,
            }
        )
    return {
        "items": items,
        "incomplete": missing,
        "temperature": state if thermal else None,
        "temp": temp,
        "pm": pm,
        "outdoor_pm": out_pm,
        "outdoor_temp": out_temp,
    }
