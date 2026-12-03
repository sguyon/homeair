# Home Air code map

Start with the row for the change you want to make. For rules on editing, releasing, or working with a home's data, read [AGENTS.md](../AGENTS.md). For installs and hosting, see [SETUP.md](../SETUP.md) and [DEPLOYMENT.md](../DEPLOYMENT.md).

Home Air runs as one Flask process with a browser page that has no build step. Household history is stored locally in SQLite. Keep one Gunicorn worker. The source cache and usage limits are held in that process, as is the alert checker where alerts are available.

## Where files live

`server.py` starts Flask and registers routes. Python implementation modules live in `app/`. Flask pages are in `templates/`, browser code and images are in `static/`, and the demo's synthetic fixtures are in `demo/`. The manifest and service worker live in `app/pwa/` and are still served at `/manifest.json` and `/sw.js`.

Run `./homeair` from the root. It calls the CLI scripts in `scripts/`. Your saved settings and history stay outside the Python package.

## Where to make a change

Run commands from the repo root after installing `requirements.txt` and `requirements-dev.txt` in your development environment.

| To change | Start here | First check |
| --- | --- | --- |
| Onboarding, monitor selection, or saved settings | [onboarding.py](../app/onboarding.py) owns location edits and when to choose an outdoor source. [scripts/setup.py](../scripts/setup.py) and the browser routes in `server.py` share those rules. Browser saves keep their local guards, revision check and rollback. [config.py](../app/config.py) validates settings and backs up the file. Progress is separate from saved settings. The guarded `/api/onboarding/monitor` route connects by address without replacing a selected monitor. | `pytest -q tests/test_onboarding.py tests/test_onboarding_manual.py tests/test_setup.py tests/test_config.py` |
| Address suggestions and the Location map | [place_lookup.py](../app/place_lookup.py) serves CLI/browser lookup; [static/onboarding-location.js](../static/onboarding-location.js) owns the form, reveal clock and result controls. [static/map.js](../static/map.js) shares real routes/plumes and prepares render-only paths, framing and road labels. [static/map-reveal.js](../static/map-reveal.js) owns the setup camera, retained buildings, 2D/3D transitions and illustrative particles, including preparation, pause, visibility and cleanup. | `pytest -q tests/test_place_lookup.py tests/test_onboarding.py tests/test_server_place.py` and `node --test tests/map-reveal.test.mjs` |
| A monitor reading or its history | [sources.py](../app/sources.py) chooses Wi-Fi, cloud or stored rows. In [localnet.py](../app/localnet.py), `probe_address` checks a local IPv4 address and its Local API reply, and `Poller.connect` seeds the confirmed reading. [address_memory.py](../app/address_memory.py) keeps the last good address in an owner-only file. [history_store.py](../app/history_store.py) stores and fills history. | `pytest -q tests/test_localnet_manual.py tests/test_sources.py tests/test_history_store.py` |
| Outdoor sources or public monitors | [sources.py](../app/sources.py) fetches and caches outside data. [publicmap.py](../app/publicmap.py) asks for monitors by area or ID, not a world list. [budgets.py](../app/budgets.py) tracks upstream calls. | `pytest -q tests/test_sources.py tests/test_public_monitor.py` |
| Profiles and their limits | [profile_rules.py](../app/profile_rules.py) owns the profile registry and household/person limit layers. [indoor_rules.py](../app/indoor_rules.py) checks observation freshness and optional indoor temperature/particle actions. | `pytest -q tests/test_profile_rules.py` |
| Which action Home Air recommends and why | [air_read.py](../app/air_read.py) assembles the inputs. [summary.py](../app/summary.py) decides actions and timing without network calls. [phrases.py](../app/phrases.py) supplies explanations. | `pytest -q tests/test_summary.py tests/test_demo.py` |
| Which roads are found, when they matter, or how they look | Start with [road_data.py](../app/road_data.py) and [roads.py](../app/roads.py) for discovery and geometry, [road_timing.py](../app/road_timing.py) for timing, or [static/map.js](../static/map.js) for drawing. | `pytest -q tests/test_road_data.py tests/test_road_timing.py` or `node --test tests/page.test.mjs` |
| How road source data and map fixtures are built | [scripts/roads/](../scripts/roads/README.md) owns offline preparation and its checks. [road_store.py](../app/road_store.py) defines the SQLite format used by both the builder and the app. | `pytest -q tests/test_roads_build.py tests/test_roads_freeze_clip.py tests/test_demo.py` |
| Dashboard forecast timeline and playback | [static/map-forecast.js](../static/map-forecast.js) owns the selected time, playback, controls and selection of forecast hours. [static/map.js](../static/map.js) uses that selection to draw the map. Setup has its own illustrative reveal and does not load the forecast controls. | `pytest -q tests/test_map_forecast.py` and `node --test tests/page.test.mjs` |
| Whether and when a phone gets an alert | [alerts.py](../app/alerts.py) schedules checks. [alert_rules.py](../app/alert_rules.py) decides when to send. [alert_store.py](../app/alert_store.py) stores phone choices. [sw.js](../app/pwa/sw.js) handles notifications in the browser. | `pytest -q tests/test_alert_rules.py tests/test_alerts.py` |
| What an AI assistant can read | [agent_tools.py](../app/agent_tools.py) defines the read-only answers. [mcp_server.py](../app/mcp_server.py) serves MCP and the skill's HTTP routes. | `pytest -q tests/test_mcp.py` |
| Page layout, Summary, or live sky | [index.html](../templates/index.html), [static/app.js](../static/app.js) for refresh and chart orchestration, [static/summary.js](../static/summary.js) for rendering the Summary, or [static/sky.js](../static/sky.js) for the sky. | `node --test tests/page.test.mjs tests/summary.test.mjs` |
| HTTP routes or startup | [server.py](../server.py) is the Flask entry point. | `pytest -q tests/test_serving.py tests/test_startup.py` |
| Deploy packaging | [Dockerfile](../Dockerfile), [vercel.json](../vercel.json), and [scripts/vercel_build.sh](../scripts/vercel_build.sh) define package and deploy behavior. | `pytest -q tests/test_docker.py tests/test_vercel_config.py` |

## Trace one decision

Run `DEMO=1 PORT=5557 ./homeair serve` on a free local port, then open `/?moment=rush`. The demo has sample readings, not a real home's settings. The browser starts with `/api/current` and `/api/context` and posts the reading inputs to `/api/analyze`. `app/air_read.py` assembles the inputs. `app/summary.py` tells the demo to keep windows shut until 11 AM and air the room after 11 AM. `static/summary.js` draws those actions. The assistant reader requests the current readings and analysis, and the phone checker uses the same reader on a configured home. The demo doesn't send alerts. The existing rush example is pinned by `pytest -q tests/test_demo.py -k rush_story`.

## Boundaries to keep

- Treat saved household settings and public responses as different shapes. Use the public projection for web data and the assistant's narrower response, never the raw settings, precise address, or secrets. See the [privacy rules](../AGENTS.md#keys).
- Keep rules separate from rendering. A wording or visual change shouldn't create a second implementation of the decision. When changing an action's timing copy, check `app/alert_rules.py` too. The scheduler currently reads some displayed time labels.
- Use synthetic fixtures for checks. `tests/conftest.py` loads a reference config and supplies canned sources. Use a spare local port for a demo. Do not point tests at a running home or a hosted service.
