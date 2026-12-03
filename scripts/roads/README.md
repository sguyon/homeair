# Road data preparation

These scripts prepare road geometry and test fixtures. Home Air does not run them during setup or when drawing the map.

- [`build.py`](build.py) turns an OpenStreetMap extract into intermediate road geometry and reports. [`hpms.py`](hpms.py) adds US traffic counts, and [`speeds.py`](speeds.py) adds measured NYC slow hours where available.
- [`freeze_us.py`](freeze_us.py), [`freeze_us_clip.py`](freeze_us_clip.py) and [`check_us.py`](check_us.py) freeze and check US build inputs and test fixtures.
- [`demo.py`](demo.py) prepares the offline map fixture in [`demo/road-data/`](../../demo/road-data/) from a checked NYC source file.

The intermediate files are not installable packages. Home Air reads the pinned `data-v2` release through [`app/road_data.py`](../../app/road_data.py). The SQLite writer and reader share the format in [`app/road_store.py`](../../app/road_store.py). Browser rendering is separate in [`static/map.js`](../../static/map.js).

See [road data build commands](../../docs/roads.md#prepare-source-geometry-for-a-road-release) for the required inputs and checks.
