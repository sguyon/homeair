"""/mcp: an AI assistant's connection. What it must never do silently: speak a broken protocol, answer a page from
another site, or hand over the token, coordinates or serial numbers."""
import json
import re
from datetime import datetime, timedelta, timezone

import pytest

from app import agent_tools
import server
from app import sources
from test_sources import wifi  # noqa: F401  (the fixture: a home with serials and a stub poller)

MCP = "/mcp"


def rpc(client, method, params=None, msg_id=1, **headers):
    body = {"jsonrpc": "2.0", "method": method, **({"id": msg_id} if msg_id is not None else {}), **({"params": params} if params is not None else {})}
    return client.post(MCP, json=body, headers=headers)


def test_handshake_and_read_only_tools(client):
    init = rpc(client, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}).get_json()
    assert init["result"]["protocolVersion"] == "2025-06-18" and "tools" in init["result"]["capabilities"]
    assert rpc(client, "notifications/initialized", msg_id=None).status_code == 202
    tools = rpc(client, "tools/list").get_json()["result"]["tools"]
    assert {t["name"] for t in tools} == {"home_air_now", "home_air_history"}
    assert all(t["annotations"]["readOnlyHint"] and not t["annotations"]["destructiveHint"] for t in tools)
    probe = rpc(client, "server/discover", **{"MCP-Protocol-Version": "2026-07-28"})
    assert probe.status_code == 400 and probe.get_json()["error"]["code"] == -32600   # a 2026 client then falls back to initialize
    assert client.get(MCP).status_code == 405
    for bad in ([], {"name": {"x": 1}}, {"name": "home_air_history", "arguments": []}):   # malformed calls answer in JSON-RPC
        assert rpc(client, "tools/call", bad).get_json()["error"]["code"] == -32602


def test_a_page_on_another_site_is_refused(client):
    assert rpc(client, "ping", Origin="http://evil.example").status_code == 403
    assert rpc(client, "ping", Origin="http://evil.example:5555", Host="evil.example:5555").status_code == 421   # DNS rebinding: refused by the host check first
    assert rpc(client, "ping", Origin="http://localhost:6274").status_code == 200   # the MCP Inspector on this computer


def test_agent_route_says_why_it_cannot_answer(client, monkeypatch):
    monkeypatch.setattr(server, "MODE", "no_token")   # the skill's script reads the 409's error and says it
    answer = client.get("/api/agent/now")
    assert answer.status_code == 409 and "no AirGradient token" in answer.get_json()["error"]


def test_answer_has_readings_but_no_token_coordinates_or_serial(client, monkeypatch):
    monkeypatch.setattr(server, "TOKEN", "SECRET123")
    monkeypatch.setattr(server, "MODE", "live")
    row = {"locationId": 1, "locationName": "Bedroom", "locationType": "indoor", "serialno": "84fce6XXXX", "firmwareVersion": "3.7.0",
           "latitude": 39.95, "longitude": -75.16, "timestamp": "2026-11-21T03:00:00.000Z", "rco2": 1250, "pm02": 4, "rhum": 48, "atmp": 21}
    monkeypatch.setattr(sources, "current_rows", lambda force=False: ([row], {"state": "fresh", "age": 0}))
    result = rpc(client, "tools/call", {"name": "home_air_now", "arguments": {}}).get_json()["result"]
    assert result["isError"] is False and result["structuredContent"]["readings"]["indoor"]["co2"] == 1250
    indoor = result["structuredContent"]["readings"]["indoor"]
    # days old: the server says it's stale, so the agent says when before anything else (not a rule in two prompts)
    assert indoor["minutes_ago"] > agent_tools.STALE_READING_MINUTES and indoor["stale"] is True and "age_minutes" not in indoor
    row["timestamp"] = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat().replace("+00:00", "Z")
    fresh = rpc(client, "tools/call", {"name": "home_air_now", "arguments": {}}).get_json()["result"]["structuredContent"]
    assert fresh["readings"]["indoor"]["minutes_ago"] == 5 and fresh["readings"]["indoor"]["stale"] is False
    # an agent took ids 1 and 2 (placeholders for monitors read on the Wi-Fi) for the demo's data (23 Nov): no ids, and
    # the answer says whether it's the demo
    assert "id" not in result["structuredContent"]["readings"]["indoor"] and result["structuredContent"]["home"]["demo"] is False
    assert result["structuredContent"]["read"]["source_line"].startswith("Bedroom monitor, ")   # ready to end the answer with
    text = json.dumps(result)
    for secret in ("SECRET123", "84fce6", "3.7.0", "39.95", "75.16", "serialno", "latitude"):
        assert secret not in text, secret


@pytest.fixture
def live_readings(client, monkeypatch):
    monkeypatch.setattr(server, "MODE", "live")
    monkeypatch.setattr(sources, "smoke_status", lambda: sources.no_smoke())
    now = datetime.now(timezone.utc)
    monkeypatch.setattr(sources, "local_now", lambda here=None: now.astimezone(server.HOME_TZ))
    at = now.isoformat()
    rows = [
        {"locationId": 1, "locationName": "Bedroom", "locationType": "indoor", "via": "cloud",
         "timestamp": at, "rco2": 1200, "pm02": 4, "rhum": 55, "atmp": 21},
        {"locationId": 2, "locationName": "Yard", "locationType": "outdoor", "via": "cloud",
         "timestamp": at, "pm02": 4, "rhum": 55, "atmp": 21},
    ]
    monkeypatch.setattr(sources, "home_rows", lambda force=False: (rows, {"state": "fresh", "age": 0}))
    return rows


def agent_read(client):
    http = client.get("/api/agent/now")
    assert http.status_code == 200
    result = rpc(client, "tools/call", {"name": "home_air_now", "arguments": {}}).get_json()["result"]
    assert result["isError"] is False
    assert result["structuredContent"]["read"] == http.get_json()["read"]
    return http.get_json()["read"]


@pytest.mark.parametrize(("co2", "rh", "out_pm", "status", "actions"), [
    (1200, 55, 4, "warn", [("CO₂ inside", "warn")]),
    (1500, 55, 4, "warn", [("CO₂ inside", "warn")]),
    (1501, 12, 4, "bad", [("Humidity inside", "warn"), ("CO₂ inside", "bad")]),
    (700, 55, 44, "bad", [("PM2.5 outside", "bad")]),
])
def test_agent_reports_the_worst_action_without_reordering_summary(client, live_readings, co2, rh, out_pm, status, actions):
    indoor, outdoor = live_readings
    indoor.update(rco2=co2, rhum=rh)
    outdoor["pm02"] = out_pm
    read = agent_read(client)
    assert read["status"] == status
    # Traffic can be an extra warning at this synthetic location. It doesn't change the other actions' order or severity.
    assert [(a["what"], a["severity"]) for a in read["actions"] if a["what"] != "Traffic"] == actions
    assert read["all_clear"] is False


@pytest.mark.parametrize(("out_pm", "other"), [
    (34, ("Humidity inside", "warn")),
    (40, ("PM2.5 outside", "bad")),
])
def test_agent_keeps_severe_actions_when_more_than_three_actions_compete(client, live_readings, out_pm, other):
    from dataclasses import replace

    indoor, outdoor = live_readings
    indoor.update(rco2=1501, rhum=8, atmp=14)
    outdoor["pm02"] = out_pm
    before = server.CFG
    server.use_config(replace(before, profiles={"over65": True}))
    try:
        read = agent_read(client)
    finally:
        server.use_config(before)
    assert read["status"] == "bad"
    assert [(item["what"], item["severity"]) for item in read["actions"]] == [
        ("Temperature inside", "warn"), other, ("CO₂ inside", "bad"),
    ]


def test_agent_reports_unavailable_analysis_without_an_all_clear(client, live_readings, monkeypatch):
    from app import summary

    def fail(**inputs):
        raise ValueError("Synthetic analysis failure")

    monkeypatch.setattr(summary, "build_summary", fail)
    analyzer = client.post("/api/analyze", json={"format": "read"}).get_json()
    assert analyzer["status"] == "unavailable" and analyzer["summary"] is None
    read = agent_read(client)
    assert read["status"] == "unavailable"
    assert read["all_clear"] is False and read["actions"] == []
    assert "unavailable" in read["why"].lower() and read["written_at"] is None


def test_agent_history_works_without_a_cloud_id(wifi, monkeypatch, tmp_path):
    """A home with no token and no cloud id: the agent tool's history comes from the home's own store, and its answer holds no serial or address."""
    from test_sources import stored
    stored(tmp_path, monkeypatch)
    client = wifi({"indoor": "local", "outdoor": "local"}, token="")
    result = rpc(client, "tools/call", {"name": "home_air_history", "arguments": {"hours": 24}}).get_json()["result"]
    assert result["isError"] is False and result["structuredContent"]["samples"] > 0
    text = json.dumps(result)
    assert "84fce6" not in text and not re.search(r"\d+\.\d+\.\d+\.\d+", text)


def test_source_line_names_a_monitor_once():
    # a monitor already named "... monitor" read "Main monitor monitor, 12:58 AM" on the real home (24 Nov)
    settings = {"place": {"timezone": "America/New_York"}}
    line = agent_tools._source_line({"name": "Main monitor", "at": "2026-11-24T05:58:51Z"}, "indoor", settings)
    assert line == "Main monitor, 12:58 AM"
    line = agent_tools._source_line({"name": "Bedroom", "at": "2026-11-24T05:58:51Z"}, "indoor", settings)
    assert line == "Bedroom monitor, 12:58 AM"


def test_inputs_say_what_is_missing_off_or_stale(client, monkeypatch):
    """"Low pollen" and "no pollen key" must not read the same to an assistant (ChatGPT's review, 24 Nov)."""
    monkeypatch.setattr(server, "MODE", "live")
    row = {"locationId": 1, "locationName": "Bedroom", "locationType": "indoor", "rco2": 700, "pm02": 4, "rhum": 48, "atmp": 21,
           "timestamp": (datetime.now(timezone.utc) - timedelta(minutes=45)).isoformat().replace("+00:00", "Z")}
    monkeypatch.setattr(sources, "current_rows", lambda force=False: ([row], {"state": "fresh", "age": 0}))
    monkeypatch.setattr(sources, "pollen_state", lambda: "not_set_up")
    inputs = rpc(client, "tools/call", {"name": "home_air_now", "arguments": {}}).get_json()["result"]["structuredContent"]["inputs"]
    assert set(inputs) == {"indoor", "outdoor", "weather", "pollen", "smoke", "road"}
    assert inputs["pollen"] == {"status": "missing", "source": "Google Pollen", "why": "no pollen key"}
    assert inputs["indoor"]["status"] == "stale" and inputs["indoor"]["at"] == row["timestamp"]
    assert all(e["status"] in ("ok", "stale", "missing", "off") for e in inputs.values())
    assert all(e.get("why") for e in inputs.values() if e["status"] == "missing")
    monkeypatch.setattr(sources, "pollen_state", lambda: "off")
    inputs = rpc(client, "tools/call", {"name": "home_air_now", "arguments": {}}).get_json()["result"]["structuredContent"]["inputs"]
    assert inputs["pollen"]["status"] == "off"
    text = json.dumps(inputs)
    for secret in ("serial", "latitude", "lat", "lon"):
        assert f'"{secret}"' not in text, secret


def test_inputs_word_a_stale_monitor_and_a_fallen_back_source():
    """A stale reading kept from the Wi-Fi isn't "on the Wi-Fi" now; an indoor-only home's outdoor source that fell
    back says so, and a stale public monitor reading is stale (the code review, 24 Nov)."""
    reading = {"at": "2026-11-24T10:00:00Z", "stale": True}
    entry = agent_tools._monitor_input(reading, {"via": "local", "stale": True}, "indoor", {"place": {"indoor": "Bedroom"}})
    assert entry == {"status": "stale", "source": "the monitor's last stored reading", "at": reading["at"]}
    from app import air_read
    words = air_read.source_inputs({}, [], {"kind": "model", "fallback": "monitor"})["outdoor"]
    assert words["status"] == "ok" and "isn't reporting" in words["source"]
    merged = agent_tools._merge_inputs({"outdoor": {"status": "ok", "source": "a public monitor nearby"}},
                                       {"outdoor": {"status": "stale", "at": reading["at"]}})
    assert merged["outdoor"] == {"status": "stale", "source": "a public monitor nearby", "at": reading["at"]}
