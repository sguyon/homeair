"""Build the page's air read, profiles, and inputs to the summary rules."""

import math
from app import profile_rules
from app import indoor_rules
from dataclasses import replace
from datetime import datetime, timedelta, timezone

from app import road_timing
from app.roads import CALM_REACH_M, REACH_M
from app import sources
from app import summary as summary_rules
from app.config import bearing_in

# Startup passes server as runtime: the one owner of config, page_view, and app.

# the ones the read's outdoor_source and the summary's PM2.5 sentences use
SUMMARY_SOURCE_FACTS = ("kind", "name", "distance_km", "area_count", "fallback")
EXPIRY_RESOLUTION = timedelta(milliseconds=1)  # browser Date precision, after the inclusive reading cutoff
FORECAST_HOURS = 12  # h: how far the dashboard's Coming up and road map look ahead
# ── Air summary (the new page) ──────────────────────────────────────────
# Rules decide every verdict and every sentence.

# The current config owns household lines; the Summary receives them explicitly.


def get_wind_cardinal(degrees):
    """Convert wind direction degrees to cardinal direction."""
    if degrees is None:
        return "variable"
    dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
            "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
    return dirs[round(degrees / 22.5) % 16]


def hourly_forecast(weather, air, *, now=None):
    """The next 12 hours (13 entries from the current local hour), for Coming up and the model's LATER facts:
    rain, temperature, dew point, UV, the model's outdoor PM2.5, and whether the wind carries the road's exhaust here."""
    hourly = weather.get("hourly") or {}
    times = hourly.get("time") or []
    now_key = (now or sources.local_now()).strftime("%Y-%m-%dT%H:00")
    start = next((k for k, t in enumerate(times) if t >= now_key), len(times))
    def col(name, k):
        vals = hourly.get(name) or []
        return vals[k] if k < len(vals) else None
    return [{
        "time": times[k],
        "pop": col("precipitation_probability", k),
        "precip": col("precipitation", k),
        "code": col("weather_code", k),
        "temp": col("temperature_2m", k),
        "dew": col("dew_point_2m", k),
        "wind_dir": col("wind_direction_10m", k),
        "uv": col("uv_index", k),
        "pm25": air.get(times[k]),   # the air-quality model's outdoor PM2.5 for that hour
        # whether that hour's wind carries the road's exhaust here (None without a wind direction; False without a road)
        "bqe_toward": None if col("wind_direction_10m", k) is None else
        road_traffic(int(times[k][11:13]), col("wind_direction_10m", k))["toward"],
    } for k in range(start, min(start + FORECAST_HOURS + 1, len(times)))]


def home_name():
    """The home's place name in a sentence; "your home" until it has a place."""
    return runtime.CFG.place.name or "your home"


# What speaks for outside in an indoor-only home (sources.outdoor_source's kind), in the words an assistant repeats.
OUTDOOR_SOURCE_WORDS = {"monitor": "a public monitor nearby", "area": "the area's public monitors",
                        "model": "the air-quality forecast model"}
# Why an input is missing, from sources' states ("needs_place", "not_set_up", or on but no answer).
MISSING_WHY = {"needs_place": "no place set yet", "not_set_up": "no pollen key", "error": "no answer"}


def source_inputs(weather, pollen, source):
    """Each outside input the read uses, for an assistant: {"status": ok | missing | off, "source", "why" when
    missing}. "off" is the household's choice (turned off in config.toml, no road), not something to mention."""
    def entry(state, name):
        if state == "off":
            return {"status": "off", "source": name}
        if state in MISSING_WHY:
            return {"status": "missing", "source": name, "why": MISSING_WHY[state]}
        return {"status": "ok", "source": name}
    answered = any(weather.get(k) is not None for k in ("temperature_2m", "wind_direction_10m", "relative_humidity_2m"))
    pollen_state = sources.pollen_state()
    smoke_state = sources.source_state("smoke") or ("ok" if sources.smoke_status().get("checked") else "error")
    road = active_road()
    out = {"weather": entry("ok" if answered else "error" if sources.place_known() else "needs_place", "Open-Meteo"),
           "pollen": entry(("ok" if pollen else "error") if pollen_state == "ok" else pollen_state, "Google Pollen"),
           "smoke": entry(smoke_state, "NOAA's smoke map"),
           "road": entry("ok", road.name) if road else entry("off", "no road set")}
    if source is not None:   # an indoor-only home: what speaks for outside (the home's own outdoor monitor is the agent's)
        words = OUTDOOR_SOURCE_WORDS.get(source.get("kind"), "an outdoor estimate")
        if source.get("fallback") == "monitor":
            words += " (the public monitor nearby isn't reporting)"
        elif source.get("fallback") == "list":
            words += " (AirGradient's map didn't answer)"
        out["outdoor"] = entry("ok", words)
    return out


def active_road():
    """The road /api/context reports: the home's, or None. demo/data.py turns it off for a public monitor."""
    return runtime.ROAD


def home_roads():
    """The home's roads, the hand-set [road] first, then [[roads]] in file order (on or off). A seam demo/data.py
    replaces: a public monitor's page has none."""
    return runtime.CFG.roads if runtime.CFG else ()


def _wind_hours(at, weather):
    """Current wind at `at` and Open-Meteo's hourly wind ({"time", "wind_dir", "wind_kmh"}, in at's timezone),
    plus real sunrises by local date, excluding polar placeholders."""
    tz = at.tzinfo
    hw, daily = weather.get("hourly") or {}, weather.get("daily") or {}
    col = lambda name, k: (hw.get(name) or [])[k] if k < len(hw.get(name) or []) else None
    hourly = [{"time": sources._local(t, tz), "wind_dir": col("wind_direction_10m", k), "wind_kmh": col("wind_speed_10m", k)}
              for k, t in enumerate(hw.get("time") or [])]
    rises, sets = ([sources._local(t, tz) if t else None for t in daily.get(key) or []]
                   for key in ("sunrise", "sunset"))
    sunrises = {s.date(): s for s in road_timing.real_sunrises(rises, sets)}
    current = weather.get("current") or {}
    if current.get("wind_direction_10m") is not None and current.get("wind_speed_10m") is not None:
        hourly.append({"time": at, "wind_dir": current["wind_direction_10m"], "wind_kmh": current["wind_speed_10m"]})
    return hourly, sunrises


def roads_now(at, weather, roads=None):
    """For each road with `on`, in selection order: {"road": RoadEntry, "index", "reaching", "strength", "why", "until",
    "until_why", "wind_after", "toward_home", "far_toward", "busy_source", "light_wind"} at the
    local time `at`, from Open-Meteo's answer (current wind, hourly wind, daily sunrise). The one flag behind the traffic
    action, the run action, /api/context and the live sky. `until` only for a road reaching now. `roads`: the config's
    roads (Config.roads); home_roads() by default."""
    roads = home_roads() if roads is None else roads
    current = weather.get("current") or {}
    hourly, sunrises = _wind_hours(at, weather)
    return _road_rows(at, current.get("wind_direction_10m"), current.get("wind_speed_10m"), hourly, sunrises, roads)


def _road_rows(at, wind_dir, wind_kmh, hourly, sunrises, roads):
    sunrise = road_timing.sunrise_for(at, sunrises.values())
    out = []
    for index, road in enumerate(roads):
        if not road.on:
            continue
        row = road_timing.road_now(road, at, wind_dir, wind_kmh, sunrise)
        until = road_timing.road_until(road, at, hourly, sunrises) if row["reaching"] else None
        end, wind_after = road_timing.end_reason(road, until, hourly, row["why"] == "calm")
        if row["reaching"] and until is None and road_timing.forecast_covers(at, hourly):
            end = "steady"   # no change within road_timing.UNTIL_HOURS of known wind
        out.append({"road": road, "index": index, **row, "until": until, "until_why": end, "wind_after": wind_after,
                    "toward_home": road_timing.toward_home(road, wind_dir),
                    "far_toward": road_timing.far_toward(road, wind_dir),
                    "busy_source": road_timing.busy_windows(road, at.weekday() < 5)[1],
                    "light_wind": wind_kmh is not None and wind_kmh < road_timing.CALM_KMH})
    return out


STRENGTH_ORDER = {"peak": 0, "high": 1, "low": 2}   # the live sky reads the road that matters most first


def sky_order(rows):
    """roads_now's rows for the live sky: roads reaching now first, then peak, high, low; selection order within a tie."""
    return sorted(rows, key=lambda row: (not row["reaching"], STRENGTH_ORDER[row["strength"]]))


def road_context_rows(rows):
    """The public road projection used by live context and each map forecast frame."""
    # Sky order can change with the wind. The index still identifies the road in APP.roads and /api/road/route.
    return [{"index": r["index"], "name": r["road"].name, "short": r["road"].name.removeprefix("the "), "side": r["road"].side,
             "reaching": r["reaching"], "strength": r["strength"], "why": r["why"],
             "until": r["until"].isoformat() if r["until"] else None, "until_why": r["until_why"],
             "wind_after": r["wind_after"], "toward_home": r["toward_home"], "far_toward": r["far_toward"],
             "busy_source": r["busy_source"], "light_wind": r["light_wind"], "band": r["road"].band,
             "horizon_h": road_timing.UNTIL_HOURS,
             "reach_m": CALM_REACH_M if r["why"] == "calm" else REACH_M} for r in sky_order(rows)]


def map_road_forecast(now, weather, roads):
    """Upcoming hourly map frames from the weather already fetched for this context."""
    if not any(road.on for road in roads):
        return []
    hourly, sunrises = _wind_hours(now, weather)
    start = now.astimezone(timezone.utc)
    end = start + timedelta(hours=FORECAST_HOURS)
    future = {}
    for hour in hourly:
        instant = hour["time"].astimezone(timezone.utc)
        if start < instant <= end:
            future[instant] = hour

    frames = []
    for instant in sorted(future)[:FORECAST_HOURS]:
        hour = future[instant]
        direction, speed = hour["wind_dir"], hour["wind_kmh"]
        known = direction is not None and speed is not None
        rows = _road_rows(hour["time"], direction if known else None, speed if known else None, hourly, sunrises, roads)
        frames.append({"time": hour["time"].isoformat(), "wind_direction": direction, "wind_speed": speed,
                       "roads": road_context_rows(rows)})
    return frames


def reaching_until(at, weather, rows):
    """While a road reaches the home now (roads_now's rows): the first wind change, busy-hour end or sunrise when none
    of the roads reaching now reaches any more; None when none reaches now, or as road_timing.all_until. A road that
    starts reaching later gets its own traffic action then."""
    reaching = [row["road"] for row in rows if row["reaching"]]
    if not reaching:
        return None
    hourly, sunrises = _wind_hours(at, weather)
    return road_timing.all_until(reaching, at, hourly, sunrises)


def run_road(rows, at):
    """The first road reaching the home now inside its slow or busy hours (a road without a hand-set rush, which
    rush_state times): {"name", "why", "end"}, `end` the hour that window ends; None without one."""
    h = at.hour + at.minute / 60
    for row in rows:
        if row["reaching"] and row["why"] in ("slow", "busy"):
            windows, _ = road_timing.busy_windows(row["road"], at.weekday() < 5)
            end = next((b for a, b in windows if a <= h < b), None)
            if end is not None:
                return {"name": row["road"].name, "why": row["why"], "end": end}
    return None


def road_traffic(hour, wind_direction):
    """The hand-set road's traffic at this hour (its rush), and whether the wind carries its exhaust here.

    Peak inside a rush window, shoulders an hour either side. The road's `toward` arc (config) holds the wind
    directions that carry its exhaust toward home (the reference home's BQE: from about 80-200°, E through S, so the road lies
    east through south within 2 km); the opposite arc carries it away; anything else is a crosswind.
    `toward` is the flag to test; wind_impact is display text. Without a road: toward False and nothing else.
    """
    if runtime.ROAD is None:
        return {"toward": False, "traffic": None, "wind_impact": None}
    hour_int = int(hour)

    # Traffic intensity by hour
    peak = next((name for a, b, name in runtime.RUSH_WINDOWS if a <= hour_int < b), None)
    if peak:
        traffic_intensity = f"PEAK ({peak} rush)"
    elif any(a - 1 <= hour_int <= b for a, b, _ in runtime.RUSH_WINDOWS):
        traffic_intensity = "HIGH (rush shoulders)"
    else:
        traffic_intensity = "LOW"

    # Wind direction impact (wind_direction is where the wind comes FROM, in degrees)
    lo, hi = runtime.ROAD.toward
    toward = wind_direction is not None and bearing_in(wind_direction, runtime.ROAD.toward)
    if wind_direction is None:
        wind_impact = "Unknown"
    elif toward:
        wind_impact = f"Blowing toward {home_name()}"
    elif bearing_in(wind_direction, ((lo + 180) % 360, (hi + 180) % 360)):
        wind_impact = "Blowing away"
    else:
        wind_impact = "Crosswind"

    return {"toward": toward, "traffic": traffic_intensity, "wind_impact": wind_impact}


def fmt_num(value, digits=1):
    if value is None:
        return "n/a"
    return f"{value:.{digits}f}" if digits else f"{round(value)}"


def fmt_hour(hour):
    hour %= 24
    return f"{hour % 12 or 12} {'AM' if hour < 12 else 'PM'}"


def until_hour(hour):
    """A whole hour after "until": 'noon' and 'midnight' instead of 12 PM and 12 AM, as summary.until."""
    return {12: "noon", 0: "midnight"}.get(hour % 24) or fmt_hour(hour)


def dew_point_c(temp_c, rh):
    if temp_c is None or rh is None or rh <= 0:
        return None
    a, b = 17.62, 243.12
    g = math.log(rh / 100) + a * temp_c / (b + temp_c)
    return b * g / (a - g)


def rush_hours():
    """The rush windows of the road in use (active_road()): the home's, or none without a road (a public monitor)."""
    return runtime.RUSH_WINDOWS if active_road() else []


def rush_state(hour):
    windows = rush_hours()
    if not windows:   # no road
        return {"in_rush": False, "name": None, "start": None, "end": None, "tomorrow": True}
    for start, end, name in windows:
        if start <= hour < end:
            return {"in_rush": True, "name": name, "start": start, "end": end}
    later = [w for w in windows if w[0] > hour]
    start, end, name = later[0] if later else windows[0]
    return {"in_rush": False, "name": name, "start": start, "end": end, "tomorrow": not later}


def clock_label(ts, now_local):
    label = ts.strftime("%-I:%M %p")
    return label if ts.date() == now_local.date() else label + " yesterday"


def stretch(points, key, is_off, now_local, hours=24):
    """The unbroken stretch where is_off holds, running up to the latest reading: {"label": "all day" or "since 3:10 PM"}."""
    vals = [(t, key(r)) for t, r in points]
    vals = [(t, v) for t, v in vals if v is not None]
    if not vals or not is_off(vals[-1][1]):
        return None
    i = len(vals) - 1
    while i > 0 and is_off(vals[i - 1][1]):
        i -= 1
    start = vals[i][0]
    whole = i == 0 and (start - (now_local - timedelta(hours=hours))).total_seconds() < 3600
    return {"label": "all day" if whole else "since " + clock_label(start, now_local)}


def co2_of(r):
    return sources.fnum(r.get("rco2_corrected", r.get("rco2")))


def rh_in_of(r):
    return sources.fnum(r.get("rhum", r.get("rhum_corrected")))


def summary_inputs(payload, co2, rh, rh_out, t_in, t_out, pm_out, pts_in, pts_out, now, source=None):
    """Gather what summary.build_summary needs from the caches the page already fills. Without an own outdoor
    monitor's history (a public monitor's page, or an indoor-only home: `source`, outdoor_source's), the chart's past
    PM2.5 is the model's; an area source's ratio to the model scales it (area_factor)."""
    tz = now.tzinfo
    weather = sources.get_open_meteo_data()
    hw, daily = weather.get("hourly") or {}, weather.get("daily") or {}
    col = lambda name, k: (hw.get(name) or [None] * (k + 1))[k] if k < len(hw.get(name) or []) else None
    hourly = [{"t": sources._local(t, tz), "temp": col("temperature_2m", k), "dew": col("dew_point_2m", k),
               "pop": col("precipitation_probability", k),
               "mm": col("precipitation", k), "uv": col("uv_index", k), "wind_dir": col("wind_direction_10m", k),
               "wind_kmh": col("wind_speed_10m", k)}
              for k, t in enumerate(hw.get("time") or [])]
    cams = sources.model_hours(now)
    pm_past = [(t, sources.pm_of(x)) for t, x in pts_out]
    model_past = [(t, v) for t, v in cams if t <= now and v is not None]
    # no own outdoor history: a public monitor (outdoor_row) or an indoor-only home (source). A home whose own outdoor
    # monitor's history is missing (AirGradient failed) keeps an empty past
    no_own_outdoor = outdoor_row() is not None or source is not None
    pm_past_model = no_own_outdoor and not pm_past and bool(model_past)
    if pm_past_model:
        pm_past = model_past
    road = active_road()
    road_rows = roads_now(now, weather)
    rises, sets = ([sources._local(t, tz) if t else None for t in daily.get(key) or []]
                   for key in ("sunrise", "sunset"))
    # Keep each sunrise's own daily sunset when missing events are omitted from the chart.
    sun = [{"t": t, "kind": "Sunrise", "sunset": sets[k] if k < len(sets) else None}
           for k, t in enumerate(rises) if t is not None]
    sun.extend({"t": t, "kind": "Sunset"} for t in sets if t is not None)
    days = sources.get_pollen_days() if sources.pollen_live() else {"today": [], "tomorrow": []}
    top = lambda types: max(types, key=lambda q: q.get("index") or 0) if types else None
    cfg = runtime.CFG
    view = runtime.page_view()
    cfg = replace(cfg, profiles=view.get('profiles') or {}, stove=view.get('stove'))
    if (view.get('public') or {}).get('id'):
        cfg = replace(cfg, limit_overrides={})
    indoor_row = observation(payload, 'indoor', temp=t_in, pm=sources.fnum(payload.get('indoor_pm25')))
    outside_row = (observation(payload, 'outdoor', temp=t_out, pm=pm_out) if source is None else
                   {**(source.get('row') or {}), 'id': (source.get('row') or {}).get('locationId'),
                    'at': (source.get('row') or {}).get('timestamp'), 'temp': t_out, 'pm': pm_out, 'via': 'public'} if source['kind'] == 'monitor' else None)
    return {"r": {"co2": co2, "rh": rh, "rh_out": rh_out, "t_in": t_in, "t_out": t_out, "pm_now": pm_out},
            'cfg': cfg, 'indoor_observation': indoor_row, 'outdoor_observation': outside_row,
            "cams": cams, "hourly": hourly,
            "co2_pts": [(t, co2_of(x)) for t, x in pts_in], "rh_pts": [(t, rh_in_of(x)) for t, x in pts_in],
            "pm_past": pm_past, "smoke": sources.get_smoke_data() if not sources.source_state("smoke") else False,
            "pollen_today": top(days.get("today")), "pollen_tomorrow": top(days.get("tomorrow")),
            "rush": rush_windows(hourly, now), "road": road.name if road else None, "sun": sun, "now": now,
            "roads": road_rows, "roads_until": reaching_until(now, weather, road_rows),
            "wind_now": (weather.get("current") or {}).get("wind_direction_10m"),
            # whose reading the PM2.5 forecast is fitted to, in its sentence: a public monitor's page says "this monitor";
            # a home's own outdoor monitor is phrases.py's default, and a home without one names its source
            **({"monitor_label": "this monitor"} if outdoor_row() is not None else {}),
            **({"source": {k: source[k] for k in SUMMARY_SOURCE_FACTS}} if source else {}),
            **({} if indoor_monitor() else {"indoor": False}),
            **({"pm_past_model": True} if pm_past_model else {}),
            **({"area_factor": source["area_factor"]} if source and source.get("area_factor") is not None else {})}


def observation(payload, kind, *, temp, pm):
    """Values and provenance from the same posted monitor row; no separate server read."""
    return {'id': payload.get(kind + '_location_id'), 'at': payload.get(kind + '_at'),
            'via': payload.get(kind + '_via'), 'stale': payload.get(kind + '_stale'),
            'offline': payload.get(kind + '_offline'),
            'temp': temp if type(payload.get(kind + '_temp_c')) in (int, float) else None,
            'pm': pm if type(payload.get(kind + '_pm25')) in (int, float) else None}


def rush_windows(hourly, now):
    """Today's and tomorrow's rush windows of the road, each with whether the forecast wind blows its exhaust here."""
    road = active_road()
    return summary_rules.rush_windows(hourly, now, rush_hours(), road.toward) if road else []


def profiles_on(profiles):
    """Only the profiles the page's view turns on: the home's config, or a public monitor's (demo/public.py)."""
    on = runtime.page_view().get("profiles") or {}
    return [n for n in profiles if on.get(n["id"], True)]


def indoor_monitor():
    """Whether the home has an indoor monitor: an outdoor-only home's summary reads nothing indoors and its toddler
    profile waits for one. A seam demo/data.py can replace."""
    return runtime.CFG is None or runtime.CFG.place is None or runtime.CFG.place.indoor is not None


def outdoor_row():
    """The outdoor monitor's latest row as AirGradient lists it (timestamp, offline), when the server holds it: None
    for a home, whose page posts its reading. demo/data.py gives a public monitor's."""
    return None


def safe_summary(inputs):
    """The new card, or None (logged) if the rules fail on odd data: the page then keeps its previous card."""
    try:
        s = summary_rules.build_summary(**inputs)
        s["profiles"] = profiles_on(s["profiles"])
        return s
    except Exception as e:  # never let the card take the whole read down
        runtime.app.logger.warning("summary failed: %s: %s", type(e).__name__, e)
        return None


def summary_fields(card):
    """Legacy read fields project the same canonical card, including browser expiry updates."""
    if card is None:
        return {'status': 'unavailable', 'why': 'The air summary is unavailable right now.',
                'also': [], 'profiles': [], 'limits': {}}
    items, missing = card.get('items') or [], card.get('incomplete') or []
    # Keep the card's order. The legacy headline and status describe the most severe action.
    head = next((item for item in items if item['severity'] == 'bad'), items[0] if items else None)
    return {
        'status':head['severity'] if head else 'muted' if missing or card.get('expired') else 'good',
        'why':head['why'] if head else 'No current reading for: ' + ', '.join(missing) + '.' if missing else
              'Readings need a refresh.' if card.get('expired') else 'Every reading is inside its limit.',
        'also':[{'text':item['action']['text'],'why':item['why'],'tone':item['severity']} for item in items if item is not head],
        'profiles':[{'id':person['id'],'name':person['name'],
                     'metric':{'toddler':'co2','sinus':'humidity','over65':'temperature'}.get(person['id'],'pm'),
                     'tone':'muted' if person['ok'] is None else 'good' if person['ok'] else 'warn',
                     'action':person['state'],'why':person['why']} for person in card.get('profiles') or []],
        'limits':card.get('limits') or {},
    }


def summary_expiry_updates(inputs, card):
    """At most two pure rule projections from this read; no fetch or client rule engine.

    When one observation expires, the other still supports its own warnings. The browser
    applies these snapshots in order, then marks the final view stale.
    """
    now = inputs['now']
    rows = {kind:inputs.get(kind + '_observation') for kind in ('indoor','outdoor')}
    deadlines = sorted({datetime.fromisoformat(row['at'].replace('Z','+00:00')) + indoor_rules.RULE_READING_MAX_AGE
                        for row in rows.values() if indoor_rules.fresh(row, now)})
    updates = []
    for deadline in deadlines:
        at = deadline + EXPIRY_RESOLUTION
        next_inputs = {**inputs, 'now':at, 'r':dict(inputs['r'])}
        remaining = False
        for kind, keys in (('indoor',('co2','rh','t_in')), ('outdoor',('pm_now','rh_out','t_out'))):
            if indoor_rules.fresh(rows[kind], at):
                remaining = True
            else:
                next_inputs[kind + '_observation'] = None
                next_inputs['r'].update(dict.fromkeys(keys))
        next_card = safe_summary(next_inputs)
        if next_card is None:
            continue
        next_card['clock'] = card['clock']  # still the same source read
        if not remaining:
            next_card.update(items=[], all_clear=False, expired=True)
        updates.append({'at':deadline.isoformat(), 'summary':next_card, **summary_fields(next_card)})
    return updates


def build_air_read(payload):
    now = sources.local_now()
    if not indoor_monitor():   # an outdoor-only home: nothing the page posts for an indoor monitor counts
        payload = {**payload, "indoor_co2": None, "indoor_humidity": None, "indoor_temp_c": None, "indoor_pm25": None,
                   "indoor_location_id": None}
    co2 = sources.fnum(payload.get("indoor_co2"))
    rh = sources.fnum(payload.get("indoor_humidity"))
    t_in = sources.fnum(payload.get("indoor_temp_c"))
    pm_out = sources.fnum(payload.get("outdoor_pm25"))
    rh_out = sources.fnum(payload.get("outdoor_humidity"))
    t_out = sources.fnum(payload.get("outdoor_temp_c"))
    if not sources.outdoor_current(outdoor_row(), now):   # offline or stale: the model speaks for PM2.5 now, not an old reading
        pm_out = rh_out = t_out = None

    wx = sources.get_open_meteo_data()
    weather = wx.get("current", {})
    source = sources.outdoor_source(now)   # None with an own outdoor monitor
    if source is not None:   # indoor-only: the server's source, not what the page posted for its outdoor entry
        row = source["row"] or {}
        pm_out = sources.pm_of(row) if row else None   # a public monitor's reading; an estimate has no "now" of its own
        # a public monitor's own temperature and humidity; else Open-Meteo's (the damp and dry rules keep working)
        rh_out = sources.fnum(row.get("rhum")) if row else sources.fnum(weather.get("relative_humidity_2m"))
        # a public monitor's atmp is kept as AirGradient's map gives it
        t_out = sources.fnum(row.get("atmp")) if row else sources.fnum(weather.get("temperature_2m"))
    wind_direction = weather.get("wind_direction_10m")
    wind_toward = road_traffic(now.hour, wind_direction)["toward"]
    smoke = sources.get_smoke_data() if not sources.source_state("smoke") else False
    pollen = sources.get_pollen_data(runtime.HOME_LAT, runtime.HOME_LON) if sources.pollen_live() else []
    rush = rush_state(now.hour)

    pts_in = sources.history_points(payload.get("indoor_location_id"), now)
    if source is None:
        pts_out = sources.history_points(payload.get("outdoor_location_id"), now)
    else:   # a public monitor's history calibrates the forecast exactly as an own monitor's; an estimate has none
        pts_out = sources._row_points(source["history"], now) if source["kind"] == "monitor" else []

    result = {'generated_at': now.isoformat(), 'clock': now.strftime('%-I:%M %p')}
    # the new card: items, profiles and the day chart, all from the rules (summary.py)
    summary_in = summary_inputs(payload, co2, rh, rh_out, t_in, t_out, pm_out, pts_in, pts_out, now, source)
    result["summary"] = safe_summary(summary_in)
    card = result['summary']
    result.update(summary_fields(card))
    if payload.get('expiry_updates') is True and card:
        result['summary_updates'] = summary_expiry_updates(summary_in, card)

    result["inputs"] = source_inputs(weather, pollen, source)
    if source is not None:   # the facts the explanations name the source with (phrases.py and the page word them)
        result["outdoor_source"] = {k: source[k] for k in SUMMARY_SOURCE_FACTS}

    return result
