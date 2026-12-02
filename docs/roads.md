# Roads near your home

During setup, Home Air finds the main roads near the home. The Summary shows an action such as "Keep the east windows shut" when wind or calm morning air brings exhaust from a followed road.

Open **Neighborhood → Road exhaust → Roads** to see the roads found, on and off, with their names, distance bands and sides. You can change the switches only from the local page on the computer running Home Air. The switches are read-only elsewhere, including on a hosted server or in a container. You can follow up to four roads, counting a hand-set road. Turning every automatic road off stops following those roads. A hand-set `[road]` remains followed. To change a road on a hosted server, follow the [settings steps](../AGENTS.md#change-your-home).

The demo's roads were selected from a checked NYC source file at its rounded Brooklyn place. Its generated `[[roads]]` are in
[`demo/config.toml`](../demo/config.toml), with the command to regenerate them using
[`scripts/roads/demo.py`](../scripts/roads/demo.py) and a checked NYC release file. A small clip in `demo/road-data/`
keeps those roads' geometry, counts and measured slow hours, with the OpenStreetMap credit and ODbL licence.
The clip's sha256 is checked before drawing routes. The demo uses the packaged clip on this computer and on Vercel;
the sample pages never download road data or read a home's road cache. The made-up morning forecast turns the wind
away from the BQE at 11 AM; the BQE's measured weekday slow hours continue until 10 PM.

## Data and license

Automatic road lookup needs the files from the [`data-v2`](https://github.com/sguyon/homeair/releases/tag/data-v2) release. If the files are unavailable, setup can finish without automatic roads. The catalog covers all 50 US states, Washington, DC, and selected regions elsewhere. A location needs one package that covers its whole lookup window. Road selection runs on this computer. The packages do not contain home or monitor locations.

Road geometry uses [OpenStreetMap](https://www.openstreetmap.org/copyright) via Geofabrik and BBBike. The derivative database is under [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/), © OpenStreetMap contributors. US traffic counts use [FHWA HPMS 2024](https://geodata.bts.gov/datasets/5e6a977c2d7c4ec1bdc82e684d3384f2/about), US public domain. New York City roadway speeds credit [NYC DOT, NYC Open Data](https://data.cityofnewyork.us/d/i4gi-tjb9). The London A102 southern approach has one historical 2024 count from the [UK Department for Transport](https://roadtraffic.dft.gov.uk/count-points/92178) under [OGL v3](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/). See the release’s `ATTRIBUTION.md` and `sources.json`. The app does not query live congestion.

Each Home Air version pins its road-data catalog. At the same place, supported data-v2 roads keep their package and switches. Earlier formats need a [fresh installation](#moving-from-an-earlier-road-release).

## Moving from an earlier road release

If you used an earlier automatic-road format, clone Home Air into a **new folder** and run `./homeair setup` there. If a coding agent runs setup, name the new folder explicitly and tell it not to reuse the linked installation. Keep the old folder private as a backup of your settings and history. The new setup does not import old automatic-road files or switches. Do not copy the old settings file over the new one.

The prepared format keeps road groups, line geometry in a spatial index, and optional observations attached to road pieces. Observations include a metric, value, year, source and method. A historical count is not a speed measurement, and adding an unsupported metric does not change Home Air’s timing rules.

## How roads are picked

Home Air searches within 1 km for OpenStreetMap motorway, trunk and primary roads (`FIND_M`), leaving out ramps and tunnels. The build joins same-name pieces only when an end of one lies within 125 m of another piece; distant roads with the same name stay separate. On numbered motorways and trunks, a local street name or a structural name (such as a bridge, ramp or upper level) uses the route number instead, unless a [reviewed name](../scripts/roads/names/) overrides that rule. NYC's reviewed name table turns this rule off for all of NYC, so NYC roads keep their reviewed or OpenStreetMap names. For example, "Main Street" on a numbered highway can become "I-95", "US-1" or "NJ-139". A distinct highway name, such as "Harbor Freeway", stays. Unnamed and route-only pieces use their first route number and join nearby pieces with that number. Each region works without a reviewed name table.

Roads are taken in this order:

1. Motorway or trunk at most 500 m away (`REACH_M`), including exactly 500 m.
2. Primary road at most 200 m away (`PRIMARY_MAX_M`).
3. Motorway or trunk beyond 500 m, up to 1 km, on calm mornings only.
4. Primary road beyond 200 m, up to 1 km: listed off, but can be switched on.

Inside each group, the nearer road comes first, then motorway before trunk before primary, then name A to Z. Home Air follows up to four roads from groups 1–3 by default. It saves up to six roads (`LIST_MAX`), including off rows, for **Around you**.

Distance bands are "within 200 m", "within 500 m" and "500 m to 1 km". The side is the eight-point compass direction to the nearest point on the road.

Points every 20 m along each road give two wind ranges: the road within 500 m, and on calm mornings, up to 2 km (`CALM_REACH_M`). A range wider than 180° (`ARC_CAP`) accepts every wind direction for that range. The page says "on several sides" when the nearer range touches all eight compass sectors.

## What "busy" means

"Busy" names a time window, taken from a hand-set schedule, measured slow hours or defaults. The traffic count and truck share are shown as context; neither changes the timing, strength or actions. Where matched, a road group in a file gets one HPMS stretch's count for the whole road, not necessarily the stretch near the home.

At the same flow, slower traffic holds more vehicles on each stretch (density = flow / speed). Home Air uses slow hours as an estimate of stop-and-go traffic. [Barth & Boriboonsomsin (2008)](https://doi.org/10.3141/2058-20) study CO₂ only. [FHWA's MOBILE6.2 example](https://www.fhwa.dot.gov/ENVIRONMENT/air_quality/conformity/research/mpe_benefits/mpe02.cfm) models NOx from 2006 light-duty vehicles on arterials, with emissions falling as speed rises in that example. EPA now uses [MOVES](https://www.epa.gov/moves), which replaced MOBILE6.2. Neither source measures traffic's NO₂ or ultrafine particles at the home, and Home Air does not calculate emissions from these sources.

NYC profiles use four weeks of weekday hourly medians for each NYC DOT link. From 5 AM to before 10 PM, an hour below half that link's own fastest hourly median across all 24 hours is slow. During setup, Home Air combines slow windows from links within 1 km of the home (`FIND_M`), in either direction; with no nearby link, it uses whole-road windows where available. These are typical hours, not live traffic. With no reading in seven days, the build can reuse slow hours from the previous file with `--previous DIR`.

Without measured hours, US defaults are 6 AM to 10 PM for highways (motorway and trunk) and 7 AM to 8 PM for primary roads, in the home's timezone. These are estimates based on one Brooklyn expressway's count profile, the BQE, not measurements across US roads. Counted roads use these defaults on weekdays and weekends. Outside the US, defaults are 7 to 10 AM and 4 to 8 PM. Weekends use the defaults for the road type. A hand-set `rush` applies every day and takes priority.

## Wind, distance and calm mornings

During busy hours, exhaust "reaches you now" when the wind comes from the road's nearer range at 7 km/h or more (`CALM_KMH`). Below 7 km/h, wind must come from the wider range during the two hours before sunrise, ending at sunrise (`CALM_BEFORE_SUNRISE_H`); busy hours are not required. Both rules need wind direction and speed; only calm reach needs solar data, the next real sunrise. Busy reach works without it, including polar days and nights. The window uses two elapsed hours across clock changes and can start the previous evening. Polar days and nights with no sunrise have no calm window. [Hu et al. (2009), summarized by UCLA](https://www.uclahealth.org/news/release/air-pollution-from-freeway-extends-further-than-previously-thought), measured the long reach 1–2 hours before sunrise in light winds, with concentrations back to background within about 300 m after sunrise. The 7 km/h cutoff is an unverified choice.

[Karner et al. (2010)](https://doi.org/10.1021/es100008x) found that most pollutants approached background levels over hundreds of metres; PM2.5 mass showed no consistent trend with distance. [HEI Special Report 17](https://www.healtheffects.org/system/files/SR17Traffic%20ReviewPressRelease011310.pdf) identifies a 300 to 500 m zone affecting 30 to 45% of people in large North American cities. These findings inform the rule. They do not measure the air at your home.

The action names the windows on the sides of the roads reaching now and ends at the first forecast wind change, end of busy hours or sunrise within 12 hours when none of those roads reaches the home; a road that starts reaching later gets its own action then. An end at sunrise is rounded to the quarter hour ("until about 6:45 AM"). Calm reach ends at sunrise even without hourly wind data. Busy reach follows its own hours and wind; sunrise does not change it. A forecast hour’s wind is used only from that hour onward. Without a known end time, it says "while the air stays calm before sunrise" for calm mornings, or names the wind direction. A short airing for CO₂ or humidity takes priority. The PM2.5 monitor does not measure traffic's NO₂ or ultrafine particles.

## Privacy

During setup, an address lookup sends the entered text to komoot's Photon service. With `--lat` and `--lon` instead of an address, Photon receives those coordinates rounded to two decimal places (about 1 km) to look up the place name. Home Air saves the exact place in `config.toml` on this computer. Home Air sends the rounded place to Open-Meteo for the timezone when needed. For a home with only an indoor monitor, Home Air asks AirGradient's public map for a box around the rounded place when the location changes or no outdoor source is saved. On this computer, Home Air filters those monitors to a 16 km box around the exact place and ranks them by distance from that point. During setup's config check, AirGradient can also receive a second box around the rounded place and, if the selected public monitor is absent from that box, its ID for place and current-reading requests.

`./homeair check --suggest` is separate from setup. When checking an indoor-only home's saved outdoor source, the command asks AirGradient's public map for an area around the rounded place. Otherwise, `--suggest` uses the coordinates as saved in `config.toml`, which may be exact, for that area request. The command may also request the saved public monitor by its id. Home Air does not run `check --suggest` during setup.

Home Air sends no home coordinates when downloading road data. GitHub sees the requested package name and IP address. The name identifies the selected metro or region, and a download redirect sends the IP address and signed download URL to the release asset host. A home server or Railway can request the saved package by the same name when its map cache is empty. The road lookup uses the exact place on this computer. The map draws a cut from around the rounded place. [GitHub privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

After setup, the place sent for weather, pollen and the map is rounded to about 1 km. The page receives the rounded place and the saved pollen ZIP when set; opening its pollen.com link sends that ZIP to pollen.com. `./homeair railway` rounds the place when `config.toml` is sent off this computer. The page gets road names, a short key made from the road's name, distance bands, compass sides, counts and truck shares where known, and whether roads reach now or lie on several sides. Agents get names, bands, sides and whether roads reach now on relevant actions, without home coordinates. Road details narrow where the home is.

`./homeair railway --service <service>` sends automatic-road arcs as eight-point sectors. Automatic map routes are cut within 3 km of the rounded place (`ROUTE_CLIP_M`). A hand-set `[road]` is an exception: its own arc in degrees is kept as the owner drew it, when `config.toml` is sent off this computer and on the page, with a distance estimate. Its map route is shown as saved.

## What the map shows

The Neighborhood map draws each followed road and where its exhaust goes now, from the same rule as the actions:

- **Likely exhaust:** the road reaches the home now. The plume is strongest at the road, fades to the rule's reach (500 m by day, 2 km in calm air before sunrise), then thins out.
- **Likely exhaust, carried away:** the wind takes the exhaust somewhere else. The same shape, paler and grey.
- Above the map, one sentence says whether a road's exhaust is likely to reach you and until when. Under the key, one line per road says where its exhaust goes and what changes it (the wind turning, the end of the busy hours, sunrise).

The map shows when exhaust is likely to reach the home, not how much: Home Air doesn't measure it. A PM2.5 monitor barely shows road exhaust: near a road, what rises is mostly ultrafine particles and NO₂, which PM2.5 mass hardly counts (Karner et al. 2010, above). The exhaust's colour follows the live sky's.

Use **2D** or **3D** when available. Choose a time on the timeline or select **Play forecast**. Select **Now** to return to current conditions. Monitor readings appear on the map only at **Now**. The exhaust drawing blends hourly forecasts, while the labels use the nearest hour. With reduced motion on, choose a time directly on the timeline.

## Coverage

| Level | Place | Data |
|---|---|---|
| Measured | BBBike's NYC box, including parts of nearby New Jersey and lower Westchester | Roads, HPMS counts where matched, measured weekday slow hours where available; defaults for the road type elsewhere |
| Counted | The 50 largest US Census metropolitan statistical areas, ranked by July 2025 population | Roads and HPMS 2024 counts where matched; US default hours |
| Counted | The rest of the 50 states, including Alaska and Hawaii; DC is included | Regional road files, HPMS 2024 counts where matched; US default hours |

Traffic counts: BTS's HPMS rows for Texas, Massachusetts, Maryland and Tennessee carry almost no route names or numbers, so roads there have no counts (they keep the US default busy hours).

The pinned `data-v2` catalog contains US and selected international packages in one compressed SQLite format. US geometry, available counts and measured NYC timing are retained. International coverage is selected areas, not every address worldwide. The catalog orders complete coverage windows; west/south core edges are included and east/north edges excluded. Longitudes wrap to `[-180°, 180°)`.

Setup checks the compressed catalog against its pinned size and SHA-256 digest. It downloads at most one package and checks both the compressed and expanded package sizes and SHA-256 digests against the catalog. The owner-only cache keeps the catalog and unpacked databases. The map reads road lines from that cache and clips them to 3 km around the rounded map point.

At startup a failed current-release lookup is retried locally at most once a day. Missing or corrupt packages referenced by saved settings can be restored on this computer, a home server or a hosted server using the pinned catalog. No newer package is silently substituted. Setup at the same place keeps the current roads and switches. `none` means covered with no main road within 1 km; `not_built` means the catalog has no coverage; a failed download remains a separate outcome.

The application has no JSON-road fallback or intermediate-format migration. The frozen demo bundle is separate and does not need a household road download.

## Prepare source geometry for a road release

For contributors and coding agents, these commands produce intermediate source geometry and reports. Their JSON files and indexes are not installable road packages. Release packaging uses `road_store.write_roads` for the SQLite databases and produces the compressed catalog and checksums. Home Air reads only its pinned release.

1. For a separate metro, add an entry to `scripts/roads/metros.toml` and review the road names.
2. Install osmium-tool and the Python packages in `requirements.txt` and `requirements-dev.txt`, then build:

   ```bash
   python3 scripts/roads/build.py <metro> <input.osm.pbf> --out DIR
   ```

3. For US metros, add `--hpms-file /path/to/HPMS2024.zip` (or `--no-counts` to omit counts). Run `python3 scripts/roads/build.py --help` for optional flags, including `--osm-date YYYY-MM-DD` when the extract has no date header and `--previous DIR` for a stale speed feed. Add public test points beside a highway, between roads, in an interstate suburb and in a rural area. Outside the US, include local tagging and names.
4. Open a pull request with the checks and credits. A place is supported when its test points pass; reviewed name overrides are optional for the US build.

## Build and check intermediate US source data

Install osmium-tool and the Python packages in `requirements.txt` and `requirements-dev.txt`. Supply the Geofabrik US extract. Download BTS’s `HPMS2024.zip` (2.6 GB) once from the [HPMS download page](https://geodata.bts.gov/datasets/5e6a977c2d7c4ec1bdc82e684d3384f2/about), then pass its path with `--hpms-file`. From the repository root:

```bash
python3 scripts/roads/build.py us us-latest.osm.pbf --out roads-out --work roads-work \
  --hpms-file /path/to/HPMS2024.zip
```

The build checks the HPMS zip’s byte size and sha256 against the pin in `scripts/roads/hpms.py` before reading counts or reusing count caches. HPMS is US public domain; credit: “FHWA, distributed by BTS (NTAD)”.

The build uses the frozen [Census metros](../scripts/roads/us-metros.json) and [state boundaries](../scripts/roads/us-states.json), reads HPMS 2024 counts by state from the local zip, and writes 50 metro files, regional files, an intermediate `index.json` and reports. Keep the Measured NYC source file and its intermediate index entry when combining US source files. Counted source files do not add NYC speed profiles. A block with no main road in its core has no file. Its 2° parent stays in `coverage.US`.

The [40 public test points](../tests/fixtures/roads/us-points.json) cover a highway, a home between roads, an interstate suburb and a rural home in each of ten metros. Expectations are checked against maps. To freeze their geometry from an extract:

```bash
python3 scripts/roads/freeze_us_clip.py us-latest.osm.pbf \
  --points tests/fixtures/roads/us-points.json --out tests/fixtures/roads/us-clip.json.gz
```

The build runs [check_us.py](../scripts/roads/check_us.py) before installing the index. To rerun the fixed points and rewrite the reports for all 50 metros in an existing output folder:

```bash
python3 - <<'PY'
import json
import sys
from pathlib import Path
sys.path.insert(0, "scripts/roads")
from check_us import check_build
folder = Path("roads-out")
check_build(json.loads((folder / "index.json").read_text()), folder,
            Path("tests/fixtures/roads/us-points.json"))
PY
```

Check `roads-out/reports/us-build.json` for each state's count joins and errors, download sizes, disk use and build time. A failed count source must be reported; "Counted" does not mean every road has a matched count. The area samples in the metro reports include water and parks; their shares are not population estimates.
