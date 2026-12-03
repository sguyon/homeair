"""The summary card's rules: which readings lead, what to do and when, the profiles row and the day chart's data.
Also AirGradient's PM2.5 correction (corrected_pm), which the neighbors and the demo's public monitors share.

Pure functions, no network or Flask: server.py and scripts/replay.py gather the inputs and call build_summary.
Spec: internal/specs/summary-redesign-spec.md.
"""
import math
from datetime import datetime, timedelta

from app import phrases
from app import road_timing
from app.config import APPLIANCES as _APPLIANCES, bearing_in
from app import profile_rules
from app import indoor_rules
from app.roads import SECTORS

OUTLOOK_HOURS = 8                  # hours of PM2.5 forecast the items and the runner look ahead
RUN_SMOOTH_HOURS = 3               # hours of measured outdoor PM2.5 used for the Runner's current state
RUN_MIN_READINGS = 2               # observations needed before calling that mean a smoothed reading
ANCHOR_FADE = timedelta(hours=6)   # how long a gap between the monitor and CAMS takes to fade (anchor_forecast)
CO2_VERY_HIGH = 1500               # ppm: above this the CO₂ action is severe, not a warning
MAX_ITEMS = 3                      # items shown on the card; the rest go on the Also line
CALIBRATION_RANGE = (0.1, 3.0)     # bounds on the monitor/CAMS factor, so a few odd hours can't zero or triple the forecast
DRIER_BY_C = 1                     # °C: outside counts as drier when its dew point is this much below the room's
DRY_AIR_LOOKAHEAD_H = 12            # hours to find drier outdoor air for a damp room with no drying appliance
NIGHT = (22, 7)                    # hours: "last night" runs from 10 PM to 7 AM
NIGHT_STALE, NIGHT_ALL = 0.5, 0.9  # share of last night over the CO₂ limit: "stale", and "all last night" (else "most of")
COLD_C = 10                        # °C: "close it after ten minutes" when it gets this cold within COLD_AHEAD
COLD_AHEAD = timedelta(hours=8)
TONIGHT_FROM = 18                  # hour: a chart starting at or after 6 PM is headed "Tonight"
SUNRISE_ROUND_MIN = 15             # minutes: a sunrise "until" rounds to the quarter hour ("until about 6:45 AM"): Open-Meteo's minute is false precision

# AirGradient's EPA correction for PM2.5 (the US EPA's correction for Plantower sensors, Barkjohn et al., extended to
# high concentrations), as AirGradient writes it in its firmware (airgradienthq/arduino, src/PMS/PMS.cpp,
# PMSBase::compensate) and its map backend (airgradienthq/airgradient-map, apps/api/src/utils/getEpaCorrectedPM.ts):
#   raw < 30:        0.524·raw − 0.0862·RH + 5.75
#   30 ≤ raw < 50:   blends the slope from 0.524 to 0.786 (f = raw/20 − 3/2)
#   50 ≤ raw < 210:  0.786·raw − 0.0862·RH + 5.75
#   210 ≤ raw < 260: blends to the high form (f = raw/50 − 21/5)
#   raw ≥ 260:       2.966 + 0.69·raw + 8.84e-4·raw²
# never below 0; a raw 0 stays 0. AirGradient's map and a home's API answer give the corrected value already; this
# corrects a row that has only the raw pm02 (the demo's made-up samples), so every PM2.5 shares one basis.
EPA_BANDS = (30, 50, 210, 260)   # µg/m³ raw: where the formula's pieces meet
EPA_SLOPE_LOW, EPA_SLOPE_MID, EPA_SLOPE_HIGH = 0.524, 0.786, 0.69   # the raw PM2.5 slope below 30, 50–210, from 260
EPA_RH = 0.0862   # µg/m³ per % relative humidity, subtracted
EPA_OFFSET, EPA_OFFSET_HIGH = 5.75, 2.966   # µg/m³: the constant term below 210, and from 260
EPA_SQUARE = 8.84e-4   # the raw² term from 260


def corrected_pm(pm02, rhum):
    """AirGradient's EPA-corrected PM2.5 (µg/m³, one decimal, as its map shows it) from a raw pm02 and the monitor's
    relative humidity (%); None without both. The formula and its sources are above EPA_BANDS."""
    try:
        raw, rh = float(pm02), min(100.0, max(0.0, float(rhum)))
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(raw) and math.isfinite(rh)):
        return None
    if raw == 0:
        return 0.0
    b30, b50, b210, b260 = EPA_BANDS
    if raw < b30:
        value = EPA_SLOPE_LOW * raw - EPA_RH * rh + EPA_OFFSET
    elif raw < b50:
        f = (raw - b30) / (b50 - b30)
        value = (EPA_SLOPE_MID * f + EPA_SLOPE_LOW * (1 - f)) * raw - EPA_RH * rh + EPA_OFFSET
    elif raw < b210:
        value = EPA_SLOPE_MID * raw - EPA_RH * rh + EPA_OFFSET
    elif raw < b260:
        f = (raw - b210) / (b260 - b210)
        value = ((EPA_SLOPE_HIGH * f + EPA_SLOPE_MID * (1 - f)) * raw - EPA_RH * rh * (1 - f) + EPA_OFFSET_HIGH * f
                 + EPA_OFFSET * (1 - f) + EPA_SQUARE * raw ** 2 * f)
    else:
        value = EPA_OFFSET_HIGH + EPA_SLOPE_HIGH * raw + EPA_SQUARE * raw ** 2
    value = round(value, 1)
    return value if value > 0 else 0.0


def clock(t):
    """'4 PM', '4:30 PM'."""
    h = t.hour % 12 or 12
    return f"{h}{'' if t.minute == 0 else f':{t.minute:02d}'} {'PM' if t.hour >= 12 else 'AM'}"


def until(t, about=False):
    """An action's "until": 'until 4 PM', 'until noon', 'until midnight'; with `about`, rounded to SUNRISE_ROUND_MIN
    ('until about 6:45 AM'), for a sunrise."""
    if about:
        q = round((t.hour * 60 + t.minute) / SUNRISE_ROUND_MIN) * SUNRISE_ROUND_MIN
        t = t.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(minutes=q)
    word = {(12, 0): "noon", (0, 0): "midnight"}.get((t.hour, t.minute)) or clock(t)
    return f"until about {word}" if about else f"until {word}"


def anchor_forecast(cams, measured_now, cams_now):
    """CAMS works on a 45 km grid and misses a nearby road, so keep its shape but start it from what the backyard
    monitor reads now. Without a measurement (or a CAMS value for now) the raw values are used, flagged False."""
    pts = [(t, v) for t, v in cams if v is not None]
    if measured_now is None or cams_now is None:
        return pts, False
    off = measured_now - cams_now
    t0 = pts[0][0] if pts else None
    # the offset fades to nothing over ANCHOR_FADE: a passing spike (a fire pit, cooking) shouldn't last all night
    fade = lambda t: max(0.0, 1 - (t - t0).total_seconds() / ANCHOR_FADE.total_seconds())
    return [(t, max(0, round(v + off * fade(t), 1))) for t, v in pts], True


def calibrate_forecast(cams, monitor_pts, now, min_hours=6):
    """CAMS runs well above the backyard monitor here (several times higher over a week of replay), so scale it by
    the median of monitor/CAMS over the last 24 hours, hour by hour. The shape stays, the level comes down, and a
    passing spike barely moves a 24-hour median. Returns (future values, factor), or (None, None) with too few
    matching hours (the caller then falls back to anchor_forecast)."""
    hour = lambda t: t.replace(minute=0, second=0, microsecond=0)
    sums = {}
    for t, v in monitor_pts:
        if v is not None and now - timedelta(hours=24) <= t <= now:
            sums.setdefault(hour(t), []).append(v)
    ratios = sorted((sum(vs) / len(vs) + .5) / (c + .5) for t, c in cams
                    if c is not None and t <= now and (vs := sums.get(hour(t))))
    if len(ratios) < min_hours:
        return None, None
    mid = len(ratios) // 2
    k = ratios[mid] if len(ratios) % 2 else (ratios[mid - 1] + ratios[mid]) / 2
    k = min(max(k, CALIBRATION_RANGE[0]), CALIBRATION_RANGE[1])
    return [(t, round(v * k, 1)) for t, v in cams if v is not None and t > now], k


def pm_outlook(pm_now, adjusted, now, hours=OUTLOOK_HOURS, limits=None):
    """Outdoor PM2.5 now and over the next `hours`: one view shared by the PM2.5 item and the pills."""
    limits = limits if limits is not None else profile_rules.values(profile_rules.household_limits())
    end = now + timedelta(hours=hours)
    fc = [(t, v) for t, v in adjusted if now < t <= end]
    best_v, best_t, forecast = pm_now, None, False
    for t, v in fc:
        if best_v is None or v > best_v:
            best_v, best_t, forecast = v, t, True
    stretches, start, last = [], None, None
    over = lambda v: round(v) > limits["pm"]   # as displayed: 15.3 reads "15", which isn't over 15
    if pm_now is not None and over(pm_now):
        start = now
    for t, v in fc:
        if over(v):
            start = start or t
            last = t
        elif start is not None:
            stretches.append((start, t))
            start = None
    if start is not None:
        stretches.append((start, (last or now) + timedelta(hours=1)))
    return {"now": pm_now, "max": best_v, "max_at": best_t, "forecast": forecast, "over": stretches,
            "high": best_v is not None and round(best_v) > limits["pm_high"], "cause": None}


def _n(v):
    return f"{round(v):,}"


def _over_context(value, limit):
    return f"{round((value / limit - 1) * 100)}% over the {limit} limit" if limit else "Over the 0 limit"


def candidates(r, outlook, pollen_today, night=None, limits=None):
    """Every reading past its limit, scored by how far past it is, highest first; a measured reading beats a
    forecast one on a tie."""
    limits = limits if limits is not None else profile_rules.values(profile_rules.household_limits())
    out = []
    co2, rh, pm_now = r.get("co2"), r.get("rh"), r.get("pm_now")
    if co2 is not None and co2 > limits["co2"]:
        out.append({"id": "co2", "score": profile_rules.upper_line_score(co2, limits["co2"]), "forecast": False,
                    "severity": "bad" if co2 > CO2_VERY_HIGH else "warn", "label": "CO₂ inside", "key": "in",
                    "num": _n(co2), "unit": "ppm", "ctx": _over_context(co2, limits["co2"]) + _night_ctx(night, limits),
                    "facts": {"co2": round(co2)}})
    if rh is not None and rh > limits["rh_damp"]:
        out.append({"id": "rh", "score": profile_rules.upper_line_score(rh, limits["rh_damp"]), "forecast": False, "label": "Humidity inside", "key": None,
                    "num": _n(rh), "unit": "%", "ctx": f"{round(rh - limits['rh_damp'])} points over {limits['rh_damp']}",
                    "facts": {"rh": round(rh), "dry": False, **({"rh_out": round(r["rh_out"])} if r.get("rh_out") is not None else {})}})
    elif rh is not None and rh < limits["rh_dry"]:
        out.append({"id": "rh", "score": limits["rh_dry"] / max(rh, 1), "forecast": False, "label": "Humidity inside", "key": None,
                    "num": _n(rh), "unit": "%", "ctx": f"{round(limits['rh_dry'] - rh)} points under {limits['rh_dry']}",
                    "facts": {"rh": round(rh), "dry": True, **({"rh_out": round(r["rh_out"])} if r.get("rh_out") is not None else {})}})
    m = outlook.get("max")
    if m is not None and round(m) > limits["pm"]:
        fc = outlook["forecast"]
        cause = outlook.get("cause")
        if fc:
            ctx = f"Peak {clock(outlook['max_at'])}" + (f", {cause}" if cause else "") + (f" · now {round(pm_now)}" if pm_now is not None else "")
        else:
            ctx = _over_context(m, limits["pm"])
        # A severe forecast peak is advice about later. Compare the current value for the severity right now.
        high_now = pm_now is not None and round(pm_now) > limits["pm_high"]
        out.append({"id": "pm", "score": profile_rules.upper_line_score(m, limits["pm"]), "forecast": fc,
                    "severity": "bad" if high_now else "warn", "label": "PM2.5 outside", "key": "out",
                    "num": _n(m), "unit": "µg/m³", "ctx": ctx,
                    "facts": {"pm": round(m), **({"pm_now": round(pm_now)} if pm_now is not None else {}),
                              **({"peak_at": clock(outlook["max_at"])} if fc else {}), **({"cause": cause} if cause else {})}})
    if pollen_today and (pollen_today.get("index") or 0) >= limits["pollen"]:
        idx, name = pollen_today["index"], pollen_today.get("name") or "Pollen"
        out.append({"id": "pollen", "score": profile_rules.upper_line_score(idx, limits["pollen"]), "forecast": False, "label": "Pollen today", "key": None,
                    "num": str(idx), "unit": "of 5", "ctx": f"{name} pollen, high today",
                    "facts": {"pollen_index": idx, "pollen_type": name.lower()}})
    out.sort(key=lambda c: (-round(c["score"], 9), c["forecast"]))
    return out


def _night_ctx(night, limits=None):
    limits = limits if limits is not None else profile_rules.values(profile_rules.household_limits())
    if not night or not night["stale"]:
        return ""
    return f" · over {limits['co2']} all last night" if night["share"] >= NIGHT_ALL else f" · over {limits['co2']} most of last night"


def last_night(co2_pts, now, limits=None):
    """Last night's CO2, 10 PM to 7 AM: {peak, share over 800, stale (over 800 at least half the night)}.
    Only from 7 AM to 10 PM: before 7 the night isn't over, after 10 a new one has started and the reading now counts."""
    limits = limits if limits is not None else profile_rules.values(profile_rules.household_limits())
    if not NIGHT[1] <= now.hour < NIGHT[0]:
        return None
    end = now.replace(hour=NIGHT[1], minute=0, second=0, microsecond=0)
    start = end - timedelta(hours=(NIGHT[1] - NIGHT[0]) % 24)
    vals = [v for t, v in co2_pts if v is not None and start <= t < end]
    if not vals:
        return None
    share = sum(v > limits["co2"] for v in vals) / len(vals)
    return {"peak": round(max(vals)), "share": round(share, 2), "stale": share >= NIGHT_STALE}


def select(cands, extra):
    """Fill the visible slots without dropping a severe action or an indoor-temperature action."""
    # Protect those slots, then keep the existing ranked order within the card and its Also line.
    priority = lambda i: (cands[i]["id"] != "indoor_temp", cands[i].get("severity") != "bad")
    visible = set(sorted(range(len(cands)), key=priority)[:MAX_ITEMS])
    items = [c for i, c in enumerate(cands) if i in visible]
    rest = [f"{c['label']} {c['num']}{'' if c['unit'] == '%' else ' '}{c['unit']}"
            for i, c in enumerate(cands) if i not in visible] + list(extra)
    if not rest:
        return items, None
    shown = rest[:2]
    tail = f", and {len(rest) - 2} more" if len(rest) > 2 else ""
    return items, "Also: " + ", ".join(shown) + tail + "."


def fmt_range(a, b):
    """'4–8 PM', '4:30–8 PM', '11 PM–1 AM'."""
    if (a.hour >= 12) == (b.hour >= 12) and a.date() == b.date():
        return clock(a).rsplit(" ", 1)[0] + "–" + clock(b)
    return clock(a) + "–" + clock(b)


def dew_point(t, rh):
    """Magnus formula, °C; None without both readings."""
    if t is None or rh is None or rh <= 0:
        return None
    g = math.log(rh / 100) + 17.62 * t / (243.12 + t)
    return 243.12 * g / (17.62 - g)


def _drier_outside(r):
    d_in, d_out = dew_point(r.get("t_in"), r.get("rh")), dew_point(r.get("t_out"), r.get("rh_out"))
    return d_in is not None and d_out is not None and d_out < d_in - DRIER_BY_C


def _first_over(outlook, now):
    """The first PM2.5-over-15 stretch that hasn't ended."""
    return next(((a, b) for a, b in outlook.get("over") or [] if b > now), None)


AC_DRY = "Run the AC’s dry mode"   # the damp-room action when the AC is the only appliance


def action(item, r, outlook, rush, now, estimate=False, hourly=(), limits=None, appliances=None):
    """What to do for one item, with its time: text, when, and when_end (ISO, the moment `when` goes stale).
    `estimate`: the outdoor PM2.5 has no reading now (an indoor-only home on the area or the model). Airing before the
    dirty stretch then reads "now, before 8 AM" ("now, before the 8 AM rush" when it starts in a rush with the wind
    toward home), so it doesn't read as a clash with "Keep windows shut · 8–11 AM".
    `hourly`: weather rows with forecast dew points, to time airing a damp room with no drying appliance."""
    limits = limits if limits is not None else profile_rules.values(profile_rules.household_limits())
    appliances = _APPLIANCES if appliances is None else appliances
    act = lambda text, when=None, end=None: {"text": text, "when": when, "when_end": end.isoformat() if end else None}
    stretch = _first_over(outlook, now)
    kind = item["id"]
    if kind == "co2":
        if stretch and stretch[0] <= now:   # dirty now: wait it out; dirty later: air before
            return act("Open a window for 10 min", f"after {clock(stretch[1])}", stretch[1])
        if stretch and stretch[0] - now <= timedelta(hours=2):
            if not estimate:
                return act("Open a window for 10 min", f"before {clock(stretch[0])}", stretch[0])
            in_rush = any(a <= stretch[0] < b and toward for a, b, toward in rush)
            at = f"the {clock(stretch[0])} rush" if in_rush else clock(stretch[0])
            return act("Open a window for 10 min", f"now, before {at}", stretch[0])
        return act("Open a window for 10 min", "now")
    if kind == "rh":
        rh = r.get("rh")
        if rh is not None and rh > limits["rh_damp"]:
            drier_now = _drier_outside(r)
            if drier_now and not stretch:
                return act("Air the room for 10 min", "drier outside")
            if "dehumidifier" in appliances:
                return act("Run the dehumidifier", f"until under {limits['rh_stop']}%")
            if "ac_dry" in appliances:
                return act(AC_DRY, f"until under {limits['rh_stop']}%")
            if not appliances and not drier_now:
                room_dew = dew_point(r.get("t_in"), rh)
                if room_dew is not None:
                    dry_hour = next((h["t"] for h in sorted(hourly, key=lambda h: h["t"])
                                     if now < h["t"] <= now + timedelta(hours=DRY_AIR_LOOKAHEAD_H)
                                     and h.get("dew") is not None and h["dew"] < room_dew - DRIER_BY_C
                                     and not any(a <= h["t"] < b for a, b in outlook.get("over") or [])), None)
                    if dry_hour is not None:
                        return act("Air the room for 10 min", f"after {clock(dry_hour)}", dry_hour)
            return act("Keep the windows shut")   # nothing to lower it: no "until under"
        if _drier_outside(r):
            return act("Keep windows shut", "while it’s this dry outside")
        return act(None)
    if kind == "pm":
        text = "Keep windows shut"   # high or not: an instruction, not a state
        if not stretch:
            return act(text, "now")
        if stretch[0] <= now:
            return act(text, until(stretch[1]), stretch[1])
        return act(text, fmt_range(*stretch), stretch[1])
    if kind == "pollen":
        return act("Keep windows shut", "today")
    return act(None)


AIRING = ("Open a window", "Air the room", "Air out")   # the action texts that open a window for a few minutes
AIRING_FOR = {"co2": "for CO₂", "rh": "to dry the room"}   # what each airing is for, in the sinus profile's exception
AIRING_WHEN = {"co2": "when CO₂ is high", "rh": "to dry the room"}   # the same, in the pollen action's reason
SHUT = ("Keep windows shut", "Windows shut", "Keep the windows shut")   # the action texts that keep the windows shut
SHUT_ITEMS = ("pm", "pollen")   # the items whose shut windows also keep a road's exhaust out


def with_airing(items):
    """A CO₂ or humidity airing wins over high pollen (a few minutes of pollen against hours of stale or damp air), so the
    pollen action's reason names it as its one exception instead of contradicting it; the action stays "Keep windows shut ·
    today", short enough for a phone's alert title. Pollen is a daily index: no better hour. The traffic action takes the
    same exception in its text. Returns what the airing is for ("for CO₂"), or None: the sinus profile's sentence names
    the same exception."""
    airing = next((it for it in items if it["id"] in AIRING_FOR and (it["action"]["text"] or "").startswith(AIRING)), None)
    for it in items:
        if it["id"] == "pollen" and airing:
            it["facts"]["airing_when"] = AIRING_WHEN[airing["id"]]
            if it['facts'].get('pollen_index', 0) <= profile_rules.POLLEN_LOW_MAX:
                it['why'] += ' A necessary short airing for CO₂ or humidity is the exception.'
            else:
                it["why"] = phrases.why("pollen", it["facts"])
                if it['facts'].get('line_note'): it['why'] += ' ' + it['facts']['line_note']
        if it["id"] == "traffic" and airing:
            it["action"]["text"] = f"{it['action']['text']}, except a short airing {AIRING_FOR[airing['id']]}"
    return AIRING_FOR[airing["id"]] if airing else None


def reconcile_windows(items, inside):
    """Keep one compatible window instruction when heat, CO₂ and particles coincide."""
    state = inside["temperature"]
    airing = [
        item
        for item in items
        if item.get("airing") or (item["action"].get("text") or "").startswith(AIRING)
    ]
    owner = next(
        (item for item in airing if item["id"] == "co2"), airing[0] if airing else None
    )
    owner_has_airing_text = bool(owner and owner.get('airing'))
    for item in items:
        if item.get("airing") and item is owner:
            item["why"] += " " + item.get("airing_text", "")
        item.pop("airing", None)
        item.pop("airing_text", None)
        if state == "warm" and (item["action"].get("text") or "").startswith(
            ("Keep windows shut", "Keep the windows shut")
        ):
            item["action"] = {
                "text": "Reduce outdoor exposure while cooling the room",
                "when": "now",
                "when_end": None,
            }
            item["why"] += (
                " Do not stay in a room that cannot be cooled; use a cooler indoor place with cleaner air."
            )
    if owner and state == "cold":
        if owner['id'] != 'indoor_pm':
            owner["action"]["text"] = "Air briefly, then close the window and warm the room"
        if not owner_has_airing_text:
            owner["why"] += " Keep any airing brief, close the window and warm the room afterwards."


def road_facts(rows):
    """What the summary says about each road: its name, band and side (never a distance or an arc)."""
    return [{"name": row["road"].name, "band": row["road"].band, "side": row["road"].side} for row in rows]


def traffic_item(reaching, end, wind_dir, now):
    """The traffic action for the roads reaching the home now (air_read.roads_now's rows with `reaching`), or None.
    `end`: the first wind change, busy-hour end or sunrise with none of them reaching (air_read.reaching_until), else
    None; `wind_dir`: the current wind in degrees, the one roads_now's flags read. The action names their sides, in
    compass order; a road that starts reaching later gets its own action then. An end that isn't on the hour is a
    sunrise: "until about" it, to the quarter hour. Score 1.0, under every reading past its limit, so an airing ranks first."""
    if not reaching:
        return None
    roads = [row["road"] for row in reaching]
    sides = sorted({row["road"].side for row in reaching if row["road"].side}, key=SECTORS.index)
    why = reaching[0]["why"]
    facts = {"roads": road_facts(reaching), "why": why}
    wind = phrases.wind_word(wind_dir)
    when = until(end, about=bool(end.minute or end.second)) if end else phrases.traffic_while(wind, why == "calm")
    return {"id": "traffic", "score": 1.0, "forecast": False, "label": "Traffic", "key": "out", "num": None, "unit": None,
            "ctx": phrases.road_names([r.name for r in roads]), "facts": facts,
            "action": {"text": phrases.traffic_text(sides), "when": when, "when_end": end.isoformat() if end else None},
            "why": phrases.why("traffic", {**facts, "wind": wind})}


def _sunrises(sun):
    """Real sunrises by local date, with the same polar filtering as the live road check."""
    rises = [e for e in sun if e["kind"] == "Sunrise"]
    return {t.date(): t for t in road_timing.real_sunrises(
        (e["t"] for e in rises), (e.get("sunset") for e in rises))}


def _reaching_at(row, at, hourly, sun):
    """Whether a road (an air_read.roads_now row) reaches the home at a forecast hour: the hour's wind and the next real
    sunrise through road_timing, or the row's flag when `at` is None (now)."""
    if at is None:
        return row["reaching"]
    h = next((h for h in hourly if _floor_hour(h["t"]) == _floor_hour(at)), {})
    sunrise = road_timing.sunrise_for(at, _sunrises(sun).values())
    return road_timing.road_now(row["road"], at, h.get("wind_dir"), h.get("wind_kmh"), sunrise)["reaching"]


def profiles_row(
    r,
    outlook,
    pollen_today,
    smoke,
    night,
    now,
    indoor=True,
    cfg=None,
    pm_past=(),
    adjusted=(),
    indoor_result=None,
):
    """Each person uses their own resolved lines; a child never lowers the Runner's high line."""
    co2, rh, pol = r.get("co2"), r.get("rh"), (pollen_today or {}).get("index")
    result = []
    indoor_result = indoor_result or {}
    for pid, spec in profile_rules.REGISTRY.items():
        if (
            cfg
            and not cfg.profiles.get(pid)
            or not cfg
            and pid not in profile_rules.LEGACY_PROFILES
        ):
            continue
        lines = profile_rules.person_limits(cfg, pid)
        limits = profile_rules.values(lines)
        facts = {
            "co2": co2,
            "rh": rh,
            "pollen_index": pol,
            "pollen_type": (pollen_today or {}).get("name"),
            "pm_now": outlook.get("now"),
            "smoke": bool(smoke),
        }
        why = None
        if pid == "toddler":
            if not indoor:
                value = (None, "Needs an indoor monitor")
            elif (
                outlook.get("max") is not None
                and round(outlook["max"]) > limits["pm_high"]
            ):
                value = (False, "Dirty outside")
            elif co2 is None:
                value = (None, "No reading")
            elif co2 > limits["co2"]:
                value = (False, "Stale indoors")
            elif night and night["stale"]:
                value = (False, "Stale last night")
                facts["night_peak"] = night["peak"]
            else:
                value = (True, "Fresh indoors")
        elif pid == "sinus":
            damp, dry = (
                rh is not None and rh > limits["rh_damp"],
                rh is not None and rh < limits["rh_dry"],
            )
            pollen_high = pol is not None and pol >= limits["pollen"]
            if damp and pollen_high:
                value = (False, "Damp + pollen")
            elif damp:
                value = (False, "Too damp")
            elif dry:
                value = (False, "Too dry")
            elif pollen_high:
                value = (
                    False,
                    "Pollen high" if pol > profile_rules.POLLEN_LOW_MAX else f"Pollen at {limits['pollen']}",
                )
            elif rh is None:
                value = (
                    (True, "Pollen low")
                    if not indoor and pol is not None
                    else (None, "No reading")
                )
            else:
                value = (True, "Pollen low" if pol is not None else "All fine")
            if pollen_high and pol <= profile_rules.POLLEN_LOW_MAX:
                why = f"Pollen is {pol} of 5, at the {spec['label']} line of {limits['pollen']}."
                if damp:
                    why += f" Humidity is {rh:g}%, above {limits['rh_damp']}%."
        elif pid == "runner":
            history = [
                v
                for t, v in pm_past
                if now - timedelta(hours=RUN_SMOOTH_HOURS) <= t <= now and v is not None
            ]
            smoothed = sum(history) / len(history) if len(history) >= RUN_MIN_READINGS else None
            personal = (
                outlook
                if cfg is None and not adjusted and not pm_past
                else pm_outlook(
                    smoothed if smoothed is not None else outlook.get("now"),
                    adjusted,
                    now,
                    limits=limits,
                )
            )
            stretch = _first_over(personal, now)
            current = smoothed if smoothed is not None else personal.get("now")
            if (
                current is not None
                and current > limits["pm_high"]
                or current is None
                and personal.get("high")
            ):
                value = (False, "Skip for now")
                limit = limits["pm_high"]
            elif current is not None and current > limits["pm"]:
                value = (False, "Go easy")
                limit = limits["pm"]
            elif stretch:
                value = (False, f"Avoid {fmt_range(*stretch)}")
                limit = limits["pm"]
            elif personal.get("max") is None:
                value = (None, "No reading")
                limit = limits["pm"]
            else:
                value = (True, "Clean air")
                limit = limits["pm"]
            if value[1] in ("Go easy", "Skip for now"):
                clear_at = next(
                    (
                        t
                        for t, v in adjusted
                        if now < t <= now + timedelta(hours=OUTLOOK_HOURS)
                        and v is not None
                        and v <= limit
                    ),
                    None,
                )
                if clear_at:
                    facts["until"] = until(clear_at)
            if smoothed is not None:
                facts["pm_smoothed"] = round(smoothed, 1)
                why = f"Outdoor PM2.5 averaged {smoothed:.1f} µg/m³ over the last 3 hours. The run limits are {limits['pm']:g} and {limits['pm_high']:g}."
                if facts.get("until"):
                    why += " Forecast: " + facts["until"] + "."
            elif value[1] in ("Go easy", "Skip for now"):
                why = f"Outdoor PM2.5 is above {limit:g} µg/m³."
            elif value[1].startswith("Avoid"):
                why = f"Outdoor PM2.5 is forecast above {limits['pm']:g} µg/m³ in those hours."
        elif pid == "asthma":
            pm_inside = indoor_result.get("pm")
            outside = outlook.get("now")
            if outside is not None and outside > limits["pm"]:
                value = (False, f"Over {limits['pm']:g} outside")
                why = f"Outdoor PM2.5 is {outside:g} µg/m³, over the {limits['pm']:g} line."
            elif rh is not None and rh > limits["rh_damp"]:
                value = (False, "Above ideal inside")
                why = f"Humidity is {rh:g}%, above the {limits['rh_damp']:g}% line."
            elif pm_inside is not None and pm_inside > limits["pm"]:
                value = (False, "Particles high indoors")
                why = f"Indoor PM2.5 is {pm_inside:g} µg/m³, over the {limits['pm']:g} line."
            elif pm_inside is None:
                value = (None, "No current indoor particle reading")
                why = "A current indoor particle reading is needed."
            elif outside is None or rh is None:
                value = (None, "No current reading")
                why = "Outdoor particles and indoor humidity are needed for this state."
            else:
                value = (True, "Clear for now")
                why = "The available particle and humidity readings are within their lines."
        else:
            temp = indoor_result.get("temp")
            state = indoor_result.get("temperature")
            value = (
                (None, "No current indoor temperature")
                if temp is None
                else (False, "Room too " + state)
                if state
                else (True, "No temperature warning")
            )
            why = (
                "A current indoor temperature reading is needed."
                if temp is None
                else f"The indoor monitor reads {indoor_rules.temperature_text(temp, cfg)}. Room limits: {indoor_rules.temperature_text(limits['room_temp_min'], cfg)} to {indoor_rules.temperature_text(limits['room_temp_max'], cfg)}."
            )
        keys = {
            "toddler": ("co2", "night_peak"),
            "sinus": ("rh", "pollen_index", "pollen_type"),
            "runner": ("pm_now", "smoke", "pm_smoothed", "until"),
        }.get(pid, tuple(facts))
        facts = {key: facts[key] for key in keys if key in facts}
        result.append(
            {
                "id": pid,
                "name": spec["label"],
                "ok": value[0],
                "state": value[1],
                "facts": facts,
                "limits": lines,
                **({"why": why} if why is not None else {}),
            }
        )
    return result


# ── The day chart's data, and the whole card ──
CHART_BEFORE = timedelta(hours=3.5)   # how much of the past the day chart shows before now
CHART_SPAN = timedelta(hours=15)      # the day chart's whole width
RAIN_SHOWN = 30                       # %: the chart's 3-hourly row shows rain from this chance of precipitation
STRONG_UV = 6                         # UV index from which the chart marks strong sun (WHO's "high")


def _floor_hour(t):
    return t.replace(minute=0, second=0, microsecond=0)


def _iso(t):
    return t.isoformat()


def timeline(now, co2_pts, rh_pts, pm_past, pm_fc_adj, hourly, sun, show_rh, pm_past_model=False, limits=None):
    """Everything the chart draws, with ISO times: measured CO₂ (and humidity when it's a damp item), PM2.5 measured
    and forecast, the 3-hourly temperature and rain row, strong-sun stretches, sunrise/sunset and night.
    pm_past_model: the past PM2.5 is the model's hours, not a monitor's (a public monitor without history), and the
    series says so ("source": "model")."""
    limits = limits if limits is not None else profile_rules.values(profile_rules.household_limits())
    t0 = _floor_hour(now - CHART_BEFORE)
    t1 = t0 + CHART_SPAN
    win = lambda ps, a, b: [[_iso(t), round(v, 1)] for t, v in ps if v is not None and a <= t <= b]
    co2 = win(co2_pts, t0, now) or None
    rh = (win(rh_pts, t0, now) or None) if show_rh else None
    by_hour = {_floor_hour(h["t"]): h for h in hourly}
    hours = []
    t = t0 + timedelta(hours=(-t0.hour) % 3)
    while t <= t1:
        h = by_hour.get(t)
        if h is not None:
            near = [x for x in hourly if t - timedelta(hours=1.5) <= x["t"] < t + timedelta(hours=1.5)]
            pop = max((x.get("pop") or 0) for x in near) if near else 0
            mm = round(sum((x.get("mm") or 0) for x in near), 1)
            hours.append({"t": _iso(t), "temp": None if h.get("temp") is None else round(h["temp"]),
                          "pop": pop if pop >= RAIN_SHOWN else None, "mm": mm if pop >= RAIN_SHOWN else None})
        t += timedelta(hours=3)
    uv, start, top = [], None, 0
    for h in sorted(hourly, key=lambda x: x["t"]):
        if not t0 <= h["t"] <= t1:
            continue
        if (h.get("uv") or 0) >= STRONG_UV:
            start = start or h["t"]
            top = max(top, round(h["uv"]))
        elif start is not None:
            uv.append([_iso(start), _iso(h["t"]), top]); start, top = None, 0
    if start is not None:
        uv.append([_iso(start), _iso(t1), top])
    events = sorted(sun, key=lambda e: e["t"])
    night, dark_from = [], None
    prev = [e for e in events if e["t"] <= t0]
    inside = [e for e in events if t0 <= e["t"] <= t1]
    # dark at the start: the last event before was a sunset, or (no earlier event known) the first one is a sunrise
    if (prev and prev[-1]["kind"] == "Sunset") or (not prev and inside and inside[0]["kind"] == "Sunrise"):
        dark_from = t0
    for e in events:
        if not t0 <= e["t"] <= t1:
            continue
        if e["kind"] == "Sunset":
            dark_from = e["t"]
        elif dark_from is not None:
            night.append([_iso(dark_from), _iso(e["t"])]); dark_from = None
    if dark_from is not None:
        night.append([_iso(dark_from), _iso(t1)])
    return {"t0": _iso(t0), "t1": _iso(t1), "now": _iso(now), "co2": co2, "rh": rh,
            "pm": {"past": win(pm_past, t0, now), "fc": [[_iso(t), round(v, 1)] for t, v in pm_fc_adj if now < t <= t1],
                   **({"source": "model"} if pm_past_model else {})},
            "hours": hours, "uv": uv,
            "sun": [{"t": _iso(e["t"]), "kind": e["kind"]} for e in events if t0 <= e["t"] <= t1],
            "night": night, "limits": {"co2": limits["co2"], "pm": limits["pm"], "rh": limits["rh_damp"]}}


def _since(pts, limit, now):
    """When the latest unbroken stretch over `limit` began, as '1:30 PM' or 'yesterday 2:20 PM' (to 10 minutes),
    or None. None too when the whole series is over, since the stretch began before it and its start is unknown."""
    vals = [(t, v) for t, v in pts if v is not None and t <= now]
    if not vals or vals[-1][1] <= limit:
        return None
    i = len(vals) - 1
    while i > 0 and vals[i - 1][1] > limit:
        i -= 1
    if i == 0 and vals[0][0] <= now - timedelta(hours=23):
        return None
    t = vals[i][0]
    t = t.replace(minute=t.minute // 10 * 10, second=0, microsecond=0)
    s = "noon" if (t.hour, t.minute) == (12, 0) else clock(t)
    return f"yesterday {s}" if t.date() < now.date() else s


def build_summary(r, cams, hourly, co2_pts, rh_pts, pm_past, smoke, pollen_today, pollen_tomorrow, rush, sun, now, road=None,
                  pm_past_model=False, monitor_label=None, area_factor=None, source=None, indoor=True, roads=(),
                  roads_until=None, wind_now=None, cfg=None, indoor_observation=None, outdoor_observation=None):
    """The whole card from the rules: items with actions and explanations, the Also line, the profiles row, the chart.
    `road` is the road's name (None without one); `rush` its rush windows from rush_windows(). With pm_past_model,
    pm_past is the model's past hours: the chart draws it, but it can't calibrate the model against itself.
    `monitor_label` names the outdoor monitor in the PM2.5 item's sentences ("your yard monitor", "this monitor");
    None leaves phrases' default, the home's outdoor monitor. `area_factor`: the public monitors' median ratio to the
    model around a home without an outdoor monitor (server.outdoor_source, "area"); without a monitor's own history to
    calibrate with, it scales the model like calibrate_forecast's factor (fit "area"), the model's past hours too.
    `source`: where a home without an outdoor monitor gets its outdoor PM2.5 ({kind, name, distance_km, area_count,
    fallback: "monitor", "list" or False}, server.outdoor_source's facts), for the PM2.5 item's sentences; None for a home with one.
    `indoor` False: an outdoor-only home. No indoor readings, whatever was passed, and the toddler profile waits for an
    indoor monitor. `roads`: air_read.roads_now's rows (the hand-set road among them); `roads_until`: the first wind change, busy-hour end or sunrise
    when none of the roads reaching now reaches (air_read.reaching_until); `wind_now`: the current wind's direction, the
    one the flags read. A reaching road makes the traffic action,
    unless a PM2.5 or pollen action already keeps the windows shut: that action then lists the roads in its facts.
    A road without a hand-set `rush` names the PM2.5 outlook's cause ("the BQE's traffic") when it reaches at the peak."""
    lines = profile_rules.household_limits(cfg)
    limits = profile_rules.values(lines)
    appliances = cfg.appliances if cfg else _APPLIANCES
    if not indoor:
        r, co2_pts, rh_pts = {**r, "co2": None, "rh": None, "t_in": None}, [], []
    cams_now = next((v for t, v in cams if _floor_hour(t) == _floor_hour(now) and v is not None), None)
    adjusted, k = calibrate_forecast(cams, [] if pm_past_model else pm_past, now)
    fit = "calibrated" if k is not None else None
    if adjusted is None and area_factor is not None:
        k = min(max(area_factor, CALIBRATION_RANGE[0]), CALIBRATION_RANGE[1])
        adjusted, fit = [(t, round(v * k, 1)) for t, v in cams if v is not None and t > now], "area"
        if pm_past_model:   # the chart's past is the model's: the same scale, so the line doesn't jump at now
            pm_past = [(t, round(v * k, 1)) for t, v in pm_past if v is not None]
    if adjusted is None:   # not enough history to calibrate: anchor to the reading now, fading over 6 hours
        adjusted, anchored = anchor_forecast([(t, v) for t, v in cams if t >= _floor_hour(now)], r.get("pm_now"), cams_now)
        fit = "anchored" if anchored else None
    outlook = pm_outlook(r.get("pm_now"), adjusted, now, limits=limits)
    if outlook["max"] is not None and round(outlook["max"]) > limits["pm"]:
        at_t = outlook["max_at"] or now
        if smoke:
            outlook["cause"] = "smoke"
        elif road and any(a <= at_t < b and toward for a, b, toward in rush):
            outlook["cause"] = f"{road} rush"
        else:   # a road without a hand-set rush (one written at setup): its busy hours and the wind at the peak
            hit = next((row["road"] for row in roads if not row["road"].rush
                        and _reaching_at(row, outlook["max_at"], hourly, sun)), None)
            if hit:
                outlook["cause"] = f"{hit.name}’s traffic"
    night = last_night(co2_pts, now, limits=limits)

    pollen_ok = pollen_today if pollen_today and (pollen_today.get("index") or 0) >= limits["pollen"] else None
    cands = candidates(r, outlook, pollen_ok, night, limits=limits)
    extra = []
    if pollen_tomorrow and (pollen_tomorrow.get("index") or 0) >= limits["pollen"] and not pollen_ok:
        level = 'at your line' if pollen_tomorrow['index'] <= profile_rules.POLLEN_LOW_MAX else 'high'
        extra.append(f"pollen {level} tomorrow ({(pollen_tomorrow.get('name') or 'pollen').lower()}), keep windows shut overnight")
    veto = ('smoke' if smoke else 'pollen' if pollen_ok else 'particles' if r.get('pm_now') is not None and r['pm_now'] > limits['pm'] else
            'rain' if any(h.get('mm', 0) and _floor_hour(h['t']) == _floor_hour(now) for h in hourly) else
            'traffic' if any(row['reaching'] for row in roads) else None)
    inside = indoor_rules.evaluate(cfg, indoor_observation, outdoor_observation, now, window_veto=veto)
    new_items = inside['items']
    # A temperature warning remains visible within the existing three-action card.
    cands.extend(new_items)
    cands.sort(key=lambda item: (item['id'] != 'indoor_temp', -round(item['score'], 9), item['forecast']))
    items, also = select(cands, extra)
    thermal_item = next((item for item in items if item['id'] == 'indoor_temp'), None)
    if thermal_item and r.get('co2') is not None and r['co2'] > limits['co2']:
        thermal_item['facts']['co2'] = r['co2']
        thermal_item['why'] += f" CO₂ is {r['co2']:g} ppm, also above the {limits['co2']:g} line."
        if not any(item['id'] == 'co2' for item in items):
            ventilation = action({'id': 'co2'}, r, outlook, rush, now, limits=limits, appliances=appliances)
            timing = ventilation['when'] or 'when needed'
            thermal_item['why'] += f" Air briefly {timing}, then close the window and {'warm' if inside['temperature'] == 'cold' else 'cool'} the room."

    estimate = source is not None and r.get("pm_now") is None   # no outdoor PM2.5 reading now: the area or the model
    # where the outdoor PM2.5 comes from, for its item's sentences (phrases.py words them)
    source_facts = {"source_kind": source["kind"], "source_name": source.get("name"), "source_km": source.get("distance_km"),
                    "area_count": source.get("area_count"), "source_fallback": source.get("fallback") or False} if source else {}
    wind_at = lambda t: next((h.get("wind_dir") for h in hourly if t is not None and _floor_hour(h["t"]) == _floor_hour(t)), None)
    for it in items:
        # whose profile the item is: its chip on the card names that profile and opens its sentence after the item's
        line_key = {'co2': 'co2', 'rh': 'rh_dry' if it['facts'].get('dry') else 'rh_damp', 'pollen': 'pollen',
                    'indoor_temp': 'room_temp_min' if inside['temperature'] == 'cold' else 'room_temp_max',
                    'indoor_pm': 'pm'}.get(it['id'], 'pm_high' if outlook.get('high') else 'pm')
        owner = lines[line_key]['source']
        it['limit_source'] = owner
        it['profile'] = owner.split(':')[1] if owner.startswith('profile:') else 'household' if owner == 'household' else {'co2':'toddler','rh':'sinus','pollen':'sinus','indoor_temp':'over65','indoor_pm':'asthma'}.get(it['id'], 'toddler' if outlook.get('high') and indoor else 'runner')
        if it['id'] in ('indoor_pm', 'indoor_temp'):
            it['why'] += ' ' + profile_rules.line_note(line_key, lines)
            continue
        it["action"] = action(it, r, outlook, rush, now, estimate=estimate, hourly=hourly, limits=limits, appliances=appliances)
        if it['id'] == 'co2' and outlook.get('high') and lines['pm_high']['source'] == 'profile:toddler':
            it['action']['text'] = 'Air out'
        f = dict(it["facts"])
        when = it["action"]["when"] or ""
        if it["id"] == "co2":
            f["since"] = _since(co2_pts, limits["co2"], now)
            if when.startswith("now, before "):   # an estimate's stretch ahead: rush fumes only when the action says so
                at = when[len("now, before "):]
                f["rush_start" if at.startswith("the ") else "dirty_at"] = at.removeprefix("the ").removesuffix(" rush")
            elif when.startswith("before "):   # the PM2.5 stretch ahead: with a road and rush hours, its rush fumes
                f["rush_start" if road and rush else "dirty_at"] = when[7:]
            elif when.startswith("after "):
                f["clean_at"] = when[6:]
            cold = next((h for h in sorted(hourly, key=lambda x: x["t"])
                         if now < h["t"] <= now + COLD_AHEAD and h.get("temp") is not None and h["temp"] <= COLD_C), None)
            if cold:
                f.update(temp_at=round(cold["temp"]), temp_time=clock(cold["t"]))
        home = {}   # facts for the sentences only, not kept on the item
        if it["id"] == "rh":
            f["drier_out"] = _drier_outside(r)
            if when.startswith("after "):
                f["dry_at"] = when[6:]
            if f["drier_out"] and not it["action"]["text"].startswith("Air"):
                f["drier_out"] = None   # drier outside, but the air there is dirty soon: say nothing about airing
            # the AC as a second option, unless it is the action; "stop at" only when something is running
            home = {"ac_too": "ac_dry" in appliances and it["action"]["text"] != AC_DRY, "appliance": bool(appliances),
                    "no_appliance": not appliances and it["action"]["text"] == "Keep the windows shut"}
        if it["id"] == "pm":
            f.update(wind_dir=wind_at(outlook["max_at"] or now), smoke=bool(smoke))
            # how the forecast was fitted, and to which monitor: its timing sentence says so
            home = {"forecast_fit": fit, **({"monitor_label": monitor_label} if monitor_label else {}), **source_facts}
        f['limit'] = limits[line_key]
        if it['id'] == 'pm' and limits['pm'] != lines['pm']['default']:
            home['pm_effect'] = f"Fine particles reach deep into the lungs. Home Air compares current and hourly readings with this home's {limits['pm']:g} µg/m³ line."
        if it['id'] == 'rh' and not f.get('dry') and limits['rh_damp'] != lines['rh_damp']['default']:
            home['rh_effect'] = f"Indoor humidity is above this home's {limits['rh_damp']:g}% line."
        it["why"] = phrases.why(it["id"], {**phrases.limit_facts(limits, cfg.place if cfg else None), **f, **home})
        note = profile_rules.line_note(line_key, lines)
        f['line_note'] = note
        if note: it['why'] += ' ' + note
        if it['id'] == 'pollen' and it['facts']['pollen_index'] <= profile_rules.POLLEN_LOW_MAX:
            it['ctx'] = f"{it['facts']['pollen_type'].capitalize()} pollen, at your line"
            it['why'] = f"Pollen is {it['facts']['pollen_index']} of 5, at the {limits['pollen']:g} line. Keep windows shut except for necessary brief airing. " + note
        it["facts"] = f
    reaching = [row for row in roads if row["reaching"]]
    shut = next((it for it in items if it["id"] in SHUT_ITEMS and (it["action"]["text"] or "").startswith(SHUT)), None)
    if reaching and shut:   # one window action: the one already shut keeps the exhaust out too
        shut["facts"]["roads"] = road_facts(reaching)
    elif reaching and len(items) < MAX_ITEMS:   # always room: only a PM2.5 or pollen item could make a third before it
        t = traffic_item(reaching, roads_until, wind_now, now)
        t["profile"] = "toddler" if outlook.get("high") and indoor else "runner"   # an "out" item's profile, as PM2.5's
        items.append(t)
    airing_for = with_airing(items)

    reconcile_windows(items, inside)
    for item in items:
        item.setdefault("severity", "warn")

    profiles = profiles_row(r, outlook, pollen_today, smoke, night, now, indoor, cfg, () if pm_past_model else pm_past, adjusted, inside)
    # the appliances pick the damp-room words, and the home's monitors the words for a missing one; like `home` above,
    # not kept as facts
    words = {**{a: True for a in appliances}, **({"source_kind": source["kind"]} if source else {}),
             **({} if indoor else {"no_indoor": True}), **({"airing_for": airing_for} if airing_for else {})}
    for n in profiles:
        if 'why' not in n:
            personal = profile_rules.values(n['limits'])
            n["why"] = phrases.pill_why(n["id"], {**phrases.limit_facts(personal, cfg.place if cfg else None), **n["facts"], **words}, n["ok"], n["state"])
        note = profile_rules.override_note(cfg, n['id'])
        if not note:
            key = {'toddler': 'pm_high' if n['state'] == 'Dirty outside' else 'co2', 'sinus': 'pollen',
                   'runner': 'pm', 'asthma': 'rh_damp' if n['state'] == 'Above ideal inside' else 'pm'}.get(n['id'])
            if key: note = profile_rules.line_note(key, n['limits'])
        if note: n['why'] += ' ' + note
    show_rh = any(i["id"] == "rh" and not i["facts"].get("dry") for i in items)
    tl = timeline(now, co2_pts, rh_pts, pm_past, adjusted, hourly, sun, show_rh, pm_past_model, limits=limits)
    t0 = datetime.fromisoformat(tl["t0"])
    expires = now + indoor_rules.RULE_READING_MAX_AGE
    for row in (indoor_observation, outdoor_observation):
        if indoor_rules.fresh(row, now):
            expires = min(expires, datetime.fromisoformat(row['at'].replace('Z', '+00:00')) + indoor_rules.RULE_READING_MAX_AGE)
    return {"label": "Tonight" if t0.hour >= TONIGHT_FROM else "Today", "clock": clock(now), "items": items, "also": also,
            "profiles": profiles, "all_clear": not items and not inside['incomplete'], "timeline": tl,
            "incomplete": inside['incomplete'], "limits": lines, 'valid_until': expires.isoformat(),
            'settings': {'profiles': dict(cfg.profiles) if cfg else {}, 'limits': limits,
                         'appliances': list(appliances), 'stove': cfg.stove if cfg else None}}



def rush_windows(hourly, now, windows, toward):
    """Today's and tomorrow's rush windows of the road as (start, end, wind_toward): toward when at least half the
    window's forecast hours blow from the arc `toward` (lo, hi) in degrees, which can cross north (lo > hi)."""
    out = []
    for d in (0, 1):
        day = (now + timedelta(days=d)).replace(hour=0, minute=0, second=0, microsecond=0)
        for start, end, _name in windows:
            a, b = day + timedelta(hours=start), day + timedelta(hours=end)
            winds = [h["wind_dir"] for h in hourly if a <= h["t"] < b and h.get("wind_dir") is not None]
            n = sum(1 for w in winds if bearing_in(w, toward))
            out.append((a, b, bool(winds) and n * 2 >= len(winds)))
    return out
