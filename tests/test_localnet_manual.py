"""The manual connection reads only a checked address and keeps only a confirmed reading."""
from datetime import datetime, timezone
import io
import json
import threading
import time

import pytest

from app import address_memory
from app import budgets
from app import localnet


IP = "192.168.1.19"
SERIAL = "84fce6000001"
OUTDOOR_SERIAL = "84fce6000002"
NOW = datetime(2026, 11, 22, 15, tzinfo=timezone.utc)
PAYLOAD = {"serialno": SERIAL, "model": "I-9PSL", "firmware": "3.7.1", "pm02Compensated": 4.2}


def unexpected(*args, **kwargs):
    pytest.fail("unexpected network request")


@pytest.mark.parametrize("address", [None, " ", "https://monitor.local", "monitor.local/path", "user@monitor.local",
                                     "monitor.local?foo", "monitor.local#foo", "monitor.local:80", "::1", "8.8.8.8",
                                     "8.8.8.8.", "monitor..local", "monitor.local\n", "a" * 64 + ".local",
                                     "ab." * 85 + "c"])
def test_manual_rejects_invalid_or_public_addresses_without_io(address):
    with pytest.raises(localnet.LocalReadError):
        localnet.probe_address(address, resolver=unexpected, reader=unexpected)
    assert budgets.usage()["used"].get("ag_local", 0) == 0


@pytest.mark.parametrize("address,name,model", [
    (f"  AIRGRADIENT_{SERIAL}.LOCAL  ", f"airgradient_{SERIAL}.local", "I-9PSL"),
    ("Monitor", "monitor", "O-1PST"),
    ("monitor.home.arpa.", "monitor.home.arpa.", "I-9PSL"),
    (IP, None, "O-1PST"),
])
def test_manual_resolves_once_and_reads_the_numeric_address(address, name, model):
    names, reads = [], []
    payload = {**PAYLOAD, "serialno": SERIAL.upper(), "model": model}

    def resolve(value):
        names.append(value)
        return ["8.8.8.8", IP]

    def read(mon, address, port):
        reads.append((address, port))
        return payload

    found, reply = localnet.probe_address(address, resolver=resolve, reader=read)
    assert reads == [(IP, 80)] and names == ([name] if name else [])
    assert found == localnet.Found(SERIAL, model, payload["firmware"], IP, 80, "manual")
    assert reply == payload and budgets.usage()["used"]["ag_local"] == 1


def test_manual_rejects_dns_without_a_local_ipv4():
    with pytest.raises(localnet.LocalReadError) as error:
        localnet.probe_address("monitor.local", resolver=lambda _: ["8.8.8.8", "::1"], reader=unexpected)
    assert "monitor.local" not in str(error.value) and "8.8.8.8" not in str(error.value)


def test_manual_does_not_wait_for_a_stalled_resolver():
    release = threading.Event()

    def resolve(_):
        release.wait(2)
        return [IP]

    began = time.monotonic()
    try:
        with pytest.raises(localnet.LocalReadError):
            localnet.probe_address("monitor.local", resolver=resolve, reader=unexpected, seconds=0.05)
        assert time.monotonic() - began < 1
    finally:
        release.set()


@pytest.mark.parametrize("payload", [[], {**PAYLOAD, "serialno": "not a serial"},
                                    {**PAYLOAD, "model": "unknown", "rco2": 612},
                                    {**PAYLOAD, "firmware": "3.1.3"}, {**PAYLOAD, "firmware": "unknown"},
                                    {**PAYLOAD, "firmware": "9" * 5000 + ".0.0"},
                                    {**PAYLOAD, "pm02Compensated": None}, {**PAYLOAD, "pm02Compensated": -1}],
                         ids=["non-object", "serial", "model", "old-firmware", "unknown-firmware",
                              "overlong-firmware", "missing-pm", "bad-pm"])
def test_manual_needs_supported_identity_and_a_good_reading(payload):
    with pytest.raises(localnet.LocalReadError):
        localnet.probe_address(IP, resolver=unexpected, reader=lambda *args: payload)


@pytest.mark.parametrize("status,body", [(200, json.dumps(PAYLOAD).encode()), (302, b"{}"),
                                        (200, b" " * (localnet.MAX_BODY_BYTES + 1))],
                         ids=["normal", "redirect", "oversize"])
def test_manual_reuses_the_bounded_tokenless_local_read(monkeypatch, status, body):
    class Body(io.BytesIO):
        def read(self, *args):
            pytest.fail("a redirect body must not be read")

    def send(adapter, request, **kwargs):
        assert not kwargs["proxies"] and kwargs["stream"]
        assert request.method == "GET" and request.url == f"http://{IP}:80/measures/current"
        assert kwargs["timeout"] == (localnet.CONNECT_TIMEOUT_S, localnet.READ_TIMEOUT_S)
        reply = localnet.requests.Response()
        reply.status_code, reply.url = status, request.url
        reply.headers["Content-Type"] = "application/json"
        if status == 302:
            reply.headers["Location"] = "/unexpected"
        reply.raw = Body(body) if status == 302 else io.BytesIO(body)
        return reply

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setattr(localnet.requests.adapters.HTTPAdapter, "send", send)
    if status == 200 and len(body) < localnet.MAX_BODY_BYTES:
        assert localnet.probe_address(IP)[1] == PAYLOAD
    else:
        with pytest.raises(localnet.LocalReadError) as error:
            localnet.probe_address(IP)
        assert IP not in str(error.value)


def test_manual_respects_the_local_call_budget(monkeypatch):
    monkeypatch.setitem(budgets.DAILY, "ag_local", 0)
    with pytest.raises(localnet.LocalReadError):
        localnet.probe_address(IP, reader=unexpected)


def test_connect_seeds_only_the_selected_monitor_and_keeps_its_address(tmp_path):
    seen, reads = [], []
    path = tmp_path / address_memory.ADDRESS_FILE
    indoor = localnet.Monitor("indoor", SERIAL, "Living room", 42, None)
    outdoor = localnet.Monitor("outdoor", OUTDOOR_SERIAL, "Outside", 43, None)
    found = localnet.Found(SERIAL, "I-9PSL", "3.7.1", IP, 80, "manual")
    outside = localnet.Found(OUTDOOR_SERIAL, "O-1PST", "3.7.1", "192.168.1.20", 80, "manual")
    now = [30]

    def read(mon, address, port):
        reads.append((mon, address, port))
        return {**PAYLOAD, "serialno": mon.serial}

    poller = localnet.Poller([indoor, outdoor], False, on_row=seen.append, read=read, clock=lambda: now[0],
                             utcnow=lambda: NOW, memory=address_memory.AddressMemory(path))
    assert poller.connect(outside, {**PAYLOAD, "serialno": OUTDOOR_SERIAL, "model": outside.model})
    outdoor_row = poller.latest("outdoor")
    assert poller.connect(found, PAYLOAD)
    assert seen[-1] == poller.latest("indoor") and seen[-1]["locationId"] == 42
    assert seen[-1]["pm02_corrected"] == 4.2 and poller.state("indoor") == "local"
    assert poller.latest("outdoor") is outdoor_row
    assert address_memory.AddressMemory(path).get(SERIAL) == (IP, 80)
    assert not poller.connect(localnet.Found("84fce6000003", "I-9PSL", "3.7.1", IP, 80), PAYLOAD)
    assert not poller.connect(found, {**PAYLOAD, "serialno": OUTDOOR_SERIAL})
    assert len(seen) == 2
    poller.tick()
    assert not reads
    now[0] += localnet.LOCAL_READ_SECONDS
    poller.tick()
    assert (indoor, IP, 80) in reads


def test_in_flight_poll_cannot_overwrite_a_new_manual_connection(tmp_path):
    path = tmp_path / address_memory.ADDRESS_FILE
    memory = address_memory.AddressMemory(path)
    memory.remember(SERIAL, "192.168.1.18")
    indoor = localnet.Monitor("indoor", SERIAL, "Living room", 1, None)
    found = localnet.Found(SERIAL, "I-9PSL", "3.7.1", IP, 80, "manual")
    seen = []

    def read(mon, address, port):
        assert poller.connect(found, PAYLOAD)
        return {**PAYLOAD, "pm02Compensated": 20}

    poller = localnet.Poller([indoor], False, on_row=seen.append, read=read, utcnow=lambda: NOW, memory=memory)
    poller.tick()
    assert [row["pm02_corrected"] for row in seen] == [4.2]
    assert poller.latest("indoor")["pm02_corrected"] == 4.2
    assert address_memory.AddressMemory(path).get(SERIAL) == (IP, 80)
