"""The selected people move one shared set of limits; explicit household choices win."""

from datetime import datetime, timedelta, timezone
import pytest
from app import config


def home(people="", extra=""):
    return config.load_config(
        {
            "CONFIG_TOML": '[place]\ntimezone="UTC"\nindoor="Bedroom"\nindoor_id=7001\n[profiles]\ntoddler=false\nsinus=false\nrunner=false\n'
            + people
            + "\n"
            + extra
        }
    )


def test_profile_layers_migration_and_runner_personal_lines():
    from app import profile_rules as rules

    cfg = home("asthma=true\n", "[limits]\npm=15\npm_high=35\nrh_damp=60\nrh_stop=55\n")
    assert (
        cfg.limits["pm"] == 9
        and cfg.limits["rh_damp"] == 50
        and cfg.limits["rh_stop"] == 45
    )
    assert rules.household_limits(cfg)["pm"] == {
        "value": 9,
        "source": "profile:asthma",
        "default": 15,
    }
    assert rules.person_limits(cfg, "runner")["pm"]["value"] == 9
    child = home().profiles | {"toddler": True, "runner": True}
    from dataclasses import replace

    cfg = replace(home(), profiles=child)
    assert rules.household_limits(cfg)["pm_high"]["value"] == 25
    assert rules.person_limits(cfg, "runner")["pm_high"]["value"] == 35
    loose = home("asthma=true\n", "[limits]\npm=20\n")
    assert rules.household_limits(loose)["pm"]["source"] == "household"
    assert rules.person_limits(loose, "asthma")["pm"]["value"] == 20
    assert "Asthma" in rules.override_note(loose, "asthma")


def test_new_profiles_and_gas_are_opt_in_and_selection_is_atomic():
    from app.onboarding import home_patch

    cfg = home()
    assert cfg.profiles["asthma"] is False and cfg.profiles["over65"] is False
    assert cfg.stove is None
    text = home_patch(
        '[place]\ntimezone="UTC"\n',
        {"profiles": [], "appliances": ["ac_dry"], "stove": "gas"},
    )
    cfg = config.load_config({"CONFIG_TOML": text})
    assert (
        not any(cfg.profiles.values())
        and cfg.stove == "gas"
        and cfg.appliances == ("ac_dry",)
    )
    assert "stove" not in home_patch(
        text, {"profiles": [], "appliances": [], "stove": None}
    )
    with pytest.raises(config.ConfigError):
        home("asthma=true\n", "[limits]\nrh_dry=48\n")
    with pytest.raises(config.ConfigError):
        home("", "[limits]\nroom_temp_min=26\nroom_temp_max=20\n")


NOW = datetime(2026, 11, 29, 17, tzinfo=timezone.utc)


def observation(temp=21, pm=4, age=0, **extra):
    return {
        "temp": temp,
        "pm": pm,
        "at": (NOW - timedelta(seconds=age)).isoformat(),
        "via": "local",
        "id": 7001,
        **extra,
    }


@pytest.mark.parametrize(
    "temp,state", [(17.9, "cold"), (18, None), (26, None), (26.1, "warm")]
)
def test_indoor_temperature_boundaries_and_missing_outdoor(temp, state):
    from app import indoor_rules

    result = indoor_rules.evaluate(home("over65=true\n"), observation(temp), None, NOW)
    assert result["temperature"] == state
    assert bool(result["items"]) == bool(state)
    if state:
        assert "window" not in result["items"][0]["action"]["text"].lower()


@pytest.mark.parametrize(
    "age,extra,eligible",
    [
        (600, {}, True),
        (601, {}, False),
        (-1, {}, False),
        (0, {"via": "stale"}, False),
        (0, {"stale": True}, False),
        (0, {"offline": True}, False),
        (0, {"at": None}, False),
    ],
)
def test_indoor_freshness_is_server_checked(age, extra, eligible):
    from app import indoor_rules

    result = indoor_rules.evaluate(
        home("over65=true\nasthma=true\n"), observation(28, 20, age, **extra), None, NOW
    )
    assert bool(result["items"]) == eligible
    assert result["incomplete"] == ([] if eligible else ["indoor_temp", "indoor_pm"])


def test_gas_and_asthma_share_one_action_without_claiming_a_cause():
    from app import indoor_rules

    for people, gas, line in [
        ("", True, 15),
        ("asthma=true\n", False, 9),
        ("asthma=true\n", True, 9),
    ]:
        cfg = home(people, '[home]\nstove="gas"\n' if gas else "")
        result = indoor_rules.evaluate(cfg, observation(pm=20), None, NOW)
        assert len(result["items"]) == 1 and result["items"][0]["id"] == "indoor_pm"
        assert result["items"][0]["facts"]["limit"] == line
        assert ("possible" in result["items"][0]["why"]) == gas
        assert not indoor_rules.evaluate(cfg, observation(pm=line), None, NOW)["items"]


def card(cfg, row=None, outdoor=None, **changes):
    from app import summary

    args = {
        "r": {"co2": 600, "rh": 45, "pm_now": 4},
        "cams": [],
        "hourly": [],
        "co2_pts": [],
        "rh_pts": [],
        "pm_past": [],
        "smoke": False,
        "pollen_today": None,
        "pollen_tomorrow": None,
        "rush": [],
        "sun": [],
        "now": NOW,
        "cfg": cfg,
        "indoor_observation": row,
        "outdoor_observation": outdoor,
    }
    args.update(changes)
    return summary.build_summary(**args)


def test_summary_keeps_temperature_visible_and_reconciles_window_conflicts():
    cfg = home("over65=true\nasthma=true\n")
    warm = card(
        cfg, observation(29, 20), smoke=True, r={"co2": 1400, "rh": 67, "pm_now": 40}
    )
    assert len(warm["items"]) == 3 and warm["items"][0]["id"] == "indoor_temp"
    assert not any(
        "keep windows shut" in item["action"]["text"].lower() for item in warm["items"]
    )
    assert "cooler indoor place" in warm["items"][0]["why"]
    assert 'CO₂ is 1400' in warm['items'][0]['why']
    cold = card(cfg, observation(17, 4), r={"co2": 1200, "rh": 45, "pm_now": 4})
    co2 = next(item for item in cold["items"] if item["id"] == "co2")
    assert "close the window and warm" in co2["action"]["text"]
    missing = card(cfg)
    assert (
        missing["incomplete"] == ["indoor_temp", "indoor_pm"]
        and missing["all_clear"] is False
    )
    assert next(p for p in missing["profiles"] if p["id"] == "asthma")["ok"] is None
    inside = card(cfg, observation(21, 20))
    assert (
        next(p for p in inside["profiles"] if p["id"] == "asthma")["state"]
        == "Particles high indoors"
    )
    measured=observation(17,4,id=7002,via='cloud')
    from dataclasses import replace
    two=replace(cfg,place=replace(cfg.place,outdoor='Porch',outdoor_id=7002))
    both=card(two,observation(17,19),outdoor=measured)
    particle=next(item for item in both['items'] if item['id']=='indoor_pm')
    assert particle['action']['text']=='Reduce indoor particle sources'
    assert particle['why'].count('warm the room')==1
    for reason in ('rain','traffic'):
        from app import indoor_rules
        warm=indoor_rules.evaluate(two,observation(29),measured,NOW,window_veto=reason)
        why=warm['items'][0]['why']
        assert reason in why.lower() and 'smoke, particles or pollen' not in why


@pytest.mark.parametrize(
    "temp,pm,via,veto,can_air",
    [
        (18, 4, "cloud", None, True),
        (30, 4, "cloud", None, False),
        (18, 20, "cloud", None, False),
        (18, 4, "stale", None, False),
        (18, 4, "cloud", "smoke", False),
    ],
)
def test_new_window_advice_requires_measured_cleaner_cooler_outdoor_air(
    temp, pm, via, veto, can_air
):
    from app import indoor_rules
    from dataclasses import replace

    cfg = home("over65=true\nasthma=true\n")
    cfg = replace(cfg, place=replace(cfg.place, outdoor="Porch", outdoor_id=7002))
    outside = {**observation(temp, pm, via=via), "id": 7002}
    got = indoor_rules.evaluate(
        cfg, observation(28, 22), outside, NOW, window_veto=veto
    )
    assert all(item["airing"] == can_air for item in got["items"])


@pytest.mark.parametrize(
    "pm,state",
    [(15, "Clean air"), (16, "Go easy"), (35, "Go easy"), (36, "Skip for now")],
)
def test_runner_uses_three_hour_mean_without_child_high_line(pm, state):
    cfg = home("")
    from dataclasses import replace

    cfg = replace(cfg, profiles={**cfg.profiles, "toddler": True, "runner": True})
    got = card(
        cfg, pm_past=[(NOW - timedelta(hours=1), pm), (NOW, pm)], r={"pm_now": pm}
    )
    runner = next(p for p in got["profiles"] if p["id"] == "runner")
    assert runner["state"] == state
    assert runner["limits"]["pm_high"]["value"] == 35
