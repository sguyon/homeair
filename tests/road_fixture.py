"""Canonical release fixtures, generated from synthetic or public road geometry; never network."""

import gzip
import hashlib
import json
from types import SimpleNamespace

from app import prepared_catalog
from app.road_store import write_roads

BASE = "https://data.example/roads"


class Catalog:
    def __init__(self, root, monkeypatch, data, boxes, country="US", name="nyc.sqlite"):
        root.mkdir(parents=True, exist_ok=True)
        path = root / name
        write_roads(path, data, "public-fixture")
        raw = path.read_bytes()
        packed = gzip.compress(raw, mtime=0)
        signed = lambda b: {"bytes": len(b), "sha256": hashlib.sha256(b).hexdigest()}
        self.record = {
            "file": name,
            **signed(raw),
            "wire": signed(packed),
            "countries": [country],
            "boxes": boxes,
        }
        self.doc = {
            "format": "prepared-roads",
            "version": 1,
            "base": BASE,
            "files": [self.record],
        }
        self.files = {name + ".gz": packed}
        self.calls = []
        self.pin(monkeypatch)

    def pin(self, monkeypatch):
        index = gzip.compress(json.dumps(self.doc).encode(), mtime=0)
        self.files["index.json.gz"] = index
        monkeypatch.setattr(
            prepared_catalog,
            "RELEASES",
            {2: (BASE, len(index), hashlib.sha256(index).hexdigest())},
        )

    def __call__(self, url, **kw):
        assert url.startswith(BASE + "/"), url
        name = url.removeprefix(BASE + "/")
        self.calls.append(name)
        body = self.files.get(name)
        return SimpleNamespace(
            status_code=200 if body is not None else 404,
            close=lambda: None,
            iter_content=lambda n: [body or b""],
        )
