"""Profile descriptions and limit layers shared by config, setup and every air read.

The stored IDs stay stable. Equal-to-default legacy values are not household
overrides; config.py records those keys for the configuration check's note.
"""

REGISTRY = {
    "toddler": {
        "label": "Kids",
        "subtitle": "Children and babies",
        "description": "Bedroom air at night and outdoor play.",
        "limits": {"pm_high": 25},
    },
    "asthma": {
        "label": "Asthma",
        "subtitle": "Or another lung or heart condition",
        "description": "Tighter limits for lung or heart conditions.",
        "limits": {"pm": 9, "rh_good": 50, "rh_damp": 50, "rh_stop": 45},
    },
    "sinus": {
        "label": "Allergies",
        "subtitle": "Pollen and sinus",
        "description": "Pollen days and damp rooms.",
        "limits": {"pollen": 2},
    },
    "over65": {
        "label": "Over 65",
        "subtitle": "Heat and cold indoors",
        "description": "Indoor heat and cold.",
        "limits": {},
    },
    "runner": {
        "label": "Runner",
        "subtitle": "Exercise outside",
        "description": "When to exercise outside.",
        "limits": {},
    },
}
LEGACY_PROFILES = ("toddler", "sinus", "runner")
LOWER_LINES = frozenset(("rh_dry", "room_temp_min"))
POLLEN_LOW_MAX = 2  # Google UPI: index2 is Low, even when it crosses a personal action line


def resolve(profiles=None, overrides=None, person=None):
    from app.config import DEFAULT_LIMITS

    profiles, overrides = profiles or {}, overrides or {}
    out = {
        key: {"value": value, "source": "default", "default": value}
        for key, value in DEFAULT_LIMITS.items()
    }
    selected = [person] if person else [key for key in REGISTRY if profiles.get(key)]
    if person == "runner" and profiles.get("asthma"):
        selected.append("asthma")
    for pid in selected:
        for key, value in REGISTRY.get(pid, {}).get("limits", {}).items():
            previous = out[key]["value"]
            if value > previous if key in LOWER_LINES else value < previous:
                out[key].update(value=value, source="profile:" + pid)
    for key, value in overrides.items():
        if key in out:
            out[key].update(value=value, source="household")
    return out


def household_limits(cfg=None):
    return resolve(cfg.profiles, cfg.limit_overrides) if cfg else resolve()


def person_limits(cfg, profile):
    return resolve(cfg.profiles, cfg.limit_overrides, profile) if cfg else resolve()


def values(lines):
    return {
        key: int(row["value"]) if float(row["value"]).is_integer() else row["value"]
        for key, row in lines.items()
    }


def override_note(cfg, profile):
    if not cfg:
        return ""
    own = resolve(cfg.profiles, person=profile)
    labels = {
        "pm": "PM2.5",
        "pm_high": "PM2.5 high",
        "pollen": "pollen",
        "rh_damp": "humidity",
        "rh_stop": "humidity target",
    }
    notes = []
    for key, value in cfg.limit_overrides.items():
        base = own[key]["value"]
        looser = value < base if key in LOWER_LINES else value > base
        if looser and base != own[key]["default"]:
            notes.append(
                f"You set {labels.get(key, key)} to {value:g}; the {REGISTRY[profile]['label']} line is {base:g}. Your value is used."
            )
    return " ".join(notes)


def upper_line_score(value, limit):
    """Rank an upper-line warning. A zero line has no ratio, so rank by the amount above it."""
    return value / limit if limit else 1 + value


def line_note(key, lines):
    row = lines[key]
    if row["source"] == "household":
        return f"The line is {row['value']:g}, set by you."
    if row["source"].startswith("profile:"):
        label = REGISTRY[row["source"].split(":")[1]]["label"]
        return f"The line is {row['value']:g} ({label}); the default is {row['default']:g}."
    return ""
