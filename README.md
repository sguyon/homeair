# <img src="static/icons/icon.svg" alt="" width="40" height="40"> Home Air

**Self-hosted, open-source home air quality app for AirGradient monitors.** It shows your readings next to the weather, pollen, wildfire smoke and traffic, and says when to open the windows, keep them shut or go for a run. It runs in the browser on a computer or phone, and includes an MCP server and a skill for Claude, ChatGPT and coding agents.

[**Try the demo**](https://homeair.app) · [Installation](#installation) · [Features](#features) · [How it works](#how-it-works)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-dark.png">
    <img src="docs/hero-light.png" alt="Home Air's page next to its phone view" width="800">
  </picture>
</p>

## Installation

### Set up with a coding agent

Claude Code or Codex can install Home Air and help you deploy it to a server when you’re ready. Paste the prompt below into your agent on this computer.

```
Read https://raw.githubusercontent.com/sguyon/homeair/main/SETUP.md and set up Home Air.
```

### Or run it locally yourself

With Git installed, run this in Terminal and finish setup in your browser.

```sh
git clone https://github.com/sguyon/homeair.git && cd homeair && ./homeair setup
```

[Deploy it yourself](DEPLOYMENT.md) · [Connect an AI assistant (MCP)](docs/agents.md)

## Features

- **Actions with timing:** for CO₂ and humidity inside, PM2.5 and pollen outside: "Keep windows shut until 11 AM", "Run outside after 6 PM", each with its reason.
- **Alerts on your phone.** Get action notifications when Home Air runs at an HTTPS address. [Set up alerts](docs/optional.md#alerts-on-your-phone)
- **Profiles:** pick the ones that match your home (a toddler, someone with sinus allergies, a runner); the page says whether the air suits each of them.
- **Road exhaust on the map.** See where wind may carry exhaust from nearby busy roads.
- **More sources:** weather, pollen (with an optional [Google key](docs/optional.md#pollen)), wildfire smoke, nearby public monitors (is bad air regional or just around your home?)
- A live sky behind the page, with the current sun, clouds and rain. Useless, but my toddler's favorite feature :)
- Installs on your phone's home screen like an app (a PWA): Share › Add to Home Screen (iPhone) or ⋮ › Install app (Android)

## Why I built it

AirGradient's dashboard shows my two monitors' readings well, but not what to do about them, and the rest lives in other apps: the weather, the pollen season, rush hour on the expressway nearby. I wanted one page that says what to do for my household (a toddler's sleep, sinus allergies, running), without hundreds of clicks to build my own dashboard.

## Limitations

- **Works best in the US:** smoke, pollen and the forecast links use US sources. Elsewhere, turn them off in `config.toml`; the rest works.
- **One or two monitors:** one indoor, one outdoor, or both. Without an outdoor monitor, Home Air uses a nearby public monitor or a modeled estimate for outdoor PM2.5. No rooms yet.
- **Wi-Fi reads need the same network** and firmware 3.1.4 or newer; from Docker, setup finds the monitors first.
- **Road coverage:** automatic lookup needs the [`data-v2`](https://github.com/sguyon/homeair/releases/tag/data-v2) release files. The catalog covers the US and selected areas elsewhere. For a covered location, setup downloads at most one regional SQLite package. [Coverage, timing and sources](docs/roads.md)

## Data and privacy

- **Your readings stay on your computer:** Home Air keeps its own history in `history.sqlite`, next to `config.toml`, until you delete it, and never sends it anywhere. Home Air on a hosted server (Railway, for example) keeps none (its charts come from AirGradient's cloud).
- **What leaves your computer.** Address searches go to Photon. Weather, pollen and map requests use your location rounded to about 1 km. Road downloads reveal the region to the data host. Home Air sends your monitor token to AirGradient if you add one. Deploying to Railway also sends Railway your saved settings and keys. [Location privacy](docs/roads.md#privacy) · [Railway setup](DEPLOYMENT.md#railway).
- **No accounts, no analytics:** logs list the sources called, never readings or keys. Only the public demo site counts visits (Vercel Web Analytics, no cookies).

## How it works

The actions are fixed rules, not a model: each compares a reading with a limit you can change in `config.toml`. The default thresholds: CO₂ 800 ppm inside, PM2.5 15 µg/m³ outside (35 for "high"), humidity 30–60% inside, pollen 3 of 5. Why these numbers, how the PM2.5 forecast is fitted to your monitor, and which corrected PM2.5 values the rules use: [docs/how-it-works.md](docs/how-it-works.md).

## Screenshots

<p align="center">
  <img src="docs/screenshot.png" alt="The full Home Air page from the demo: today's actions, the profiles, the day chart, the home monitors, local conditions and the neighborhood map" width="720">
</p>

## Credits

- Nearby monitors: [AirGradient](https://www.airgradient.com) community monitors ([API](https://api.airgradient.com/public/docs/api/v1/), [public map](https://www.airgradient.com/map/)), licensed under [CC-BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
- Weather and the PM2.5 forecast: [Open-Meteo](https://open-meteo.com) ([Weather API](https://open-meteo.com/en/docs), [Air Quality API](https://open-meteo.com/en/docs/air-quality-api)).
- Pollen: [Google Pollen API](https://developers.google.com/maps/documentation/pollen) (optional, needs a key).
- Wildfire smoke: NOAA's [Hazard Mapping System](https://www.ospo.noaa.gov/products/land/hms.html).
- Map: [MapLibre](https://maplibre.org), with tiles from [OpenFreeMap](https://openfreemap.org) and map data from [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- Device frame in the link-preview images: [Devices.css](https://github.com/picturepan2/devices.css) (MIT, `scripts/vendor/`).

## Contributing

Questions, bugs and ideas are welcome as GitHub issues. Never paste a token or key in an issue or pull request, even a partial one.

See [`AGENTS.md`](AGENTS.md#run) for running the demo and tests.

## License

[MIT](LICENSE)
