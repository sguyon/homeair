# Setup

**Done when** `./homeair setup` ends with `Live OK` or "Nothing is read yet" (no monitor found; not a failure), and opens `/setup` for a new or unfinished home, or the dashboard for an existing home. The user can save or skip the optional browser steps.

For a coding agent setting up Home Air for someone's home. Run the commands yourself. Steps 1 to 3 ask nothing. Location, profiles, equipment, monitor addresses and the token are handled on the page; do not ask those questions again in chat. Don't change the app's code. Never ask for a key in chat, read or print `.env`, or commit private settings. Ask before changing a live service or account.

One question per message, in plain words; wait for the answer. With a question tool, put the default first. Before the next question, say what you did with the answer. Don't ask what the user already said.

## 1. Get Home Air

Tested on Mac and Linux; on Windows, use WSL or Docker. In a cloud sandbox (Claude Code on the web, Codex cloud), say the app can't stay there and to run setup on their own computer, then stop. Developing in a sandbox is fine (AGENTS.md, "Run").

Run this in the folder you were opened in, or the one the user names:

```bash
linked=$(cd -P ~/.agents/skills/home-air-quality/../.. 2>/dev/null && pwd)
if [ -x "$linked/homeair" ]; then dir=$linked                                   # already set up here: use that folder
elif [ -x ./homeair ] && [ -f SETUP.md ]; then dir=.                           # this is Home Air's folder
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then dir=~/homeair   # inside another project: keep Home Air out of it
elif [ -z "$(ls -A)" ]; then dir=.                                             # an empty folder made for it
else dir=./homeair; fi
[ -x "$dir/homeair" ] || git clone https://github.com/sguyon/homeair "$dir"
cd "$dir" && pwd
```

Tell the user the printed folder, with: "Home Air is set up on this computer first. After that, you can keep Home Air on this computer, or run it on a home server or a hosted server, with the same settings." If the folder is `~/homeair` because you were inside another project, say so in one line.

Run every command below from this folder. `./homeair` runs them through `scripts/run.sh` with uv (installed if missing), else Python 3.11 or newer, and says which, or what to install. Some commands wait: `./homeair connect --wait` up to 90 s, `start` 30 s, `start-at-login on` 60 s on a Mac, `check` 10 s after a start. Use a timeout of at least 100 s; don't poll.

## 2. Run the setup command

If your commands run in a sandbox (Codex's default blocks the network and writing outside the opened folder, and asks before either: [Codex docs](https://learn.chatgpt.com/docs/agent-approvals-security)), ask the user once to let you run Home Air's commands outside it.

```bash
./homeair setup
```

About a minute: at most 3 s for the monitors, 30 s for the app, 60 s for macOS's prompt. Use a timeout of at least 150 s; don't poll. On a Mac, say as you run it: "macOS will say "homeair" can run in the background, and ask to allow "uv" to find devices on local networks: "uv" is the program Home Air runs through. Choose Allow."

It reads each AirGradient monitor on the Wi-Fi once, writes `config.toml` (serials, default names, units; no place or profiles), starts the app now and at each login, opens `/setup` for a new home (or resumes unfinished setup; existing homes open the dashboard), and checks the page and each reading. It doesn't add the skill; step 4 asks.

Its lines:

- `indoor: found on your Wi-Fi, read directly`: read on the Wi-Fi once a minute. One monitor per kind is read: the one in `config.toml`, else the lowest serial. `Also found: … To read it instead: ./homeair monitors use <serial>`: run it if the user wants that one (it checks the monitor, saves with a backup, restarts the app). Firmware older than 3.1.4, or a model setup doesn't read: not read; tell the user.
- `Settings: <path>`: the file written. An existing `config.toml` is first copied to `config.toml.bak-<time>`; the household's choices are kept.
- `Started: http://localhost:5555`: the page's address (from port 5600 up if 5555 is taken). Use the address it prints.
- `Nothing is read yet`: no monitor answered on the network. On the local Monitors page, use **Add a monitor manually** or the optional API token. **Skip** opens the dashboard with no readings. Use the same page handoff in step 3, without asking for the monitor address or token in chat.
- `WSL can't find the monitors on your Wi-Fi` (also with `a container` or `Home Air on a hosted server`): automatic discovery and the manual connection form are unavailable there. WSL can read the account through a token; prepare Docker or a hosted server on the owner's computer (step 5). In a cloud sandbox, follow step 1.
- `Waiting for the first reading on your Wi-Fi … press Allow`: Home Air started at login waits for macOS's prompt "Allow "uv" to find devices on local networks?". `No reading on your Wi-Fi after 60 s`: tell the user to turn on "uv" in System Settings › Privacy & Security › Local Network, then run `./homeair check`.
- `Start at login isn't available here (…)`: the app stops when the computer restarts; say so. `./homeair start` starts it again.
- `Problem:` or `Not live yet`: fix what the line says, then run the command again (safe to repeat).

With the token, Home Air matches monitors by serial and fills past readings; a Wi-Fi monitor not in the account (a neighbour's) is replaced by the account's monitor of that kind.

## 3. Open the setup page

Pass on the address printed by the command, including its port. The app is running now and starts at login where supported. No monitor found is an incomplete home, not a failed installation.

For a new home, say: "Home Air is open at <the printed /setup address>. Set your location, choose profiles and equipment, then check your monitors. If a monitor was missed, the local Monitors page lets you add it by address. The AirGradient API token is optional. Each step has Skip. Your choices are saved on this computer."

For an existing home, the command opens the dashboard and preserves its settings. Your home → Location, Profiles or Monitors opens the corresponding saved step. To resume an unfinished setup, open `http://localhost:<the printed port>/setup`. Never assume port 5555 if the command printed another port.

Do not repeat these forms as chat questions or wait for a token before explaining the next step. The browser saves changes directly; no separate restart is needed after a browser save. If the user closes setup, saved answers remain and an unsaved token/address is discarded.

## 4. Your home

The page has three optional steps:

1. **Location:** an exact address, neighborhood or landmark, such as **1475 Broadway, New York** or **Times Square, New York**. Suggestions send the text as the user types. Find saves a selected place and shows local conditions and nearby roads; Next opens Profiles after the user has watched or skipped the reveal. Use my location asks for browser permission. Exact coordinates stay on this computer and appear on the guarded local setup map; ordinary outside coordinate requests and the dashboard use coordinates rounded to about 1 km.
2. **Profiles:** Kids, Asthma, Allergies, Over 65 and Runner adjust the limits and actions. Dehumidifier, AC dry mode and Gas stove describe available equipment; gas cooking is only a possible particle source. The user may choose none. Next saves the whole selection.
3. **Monitors:** See the selected monitors, their current readings and where each reading came from. Local API readings are collected while Home Air runs on this computer. **Skip** opens the dashboard even when no monitors are selected.

If discovery missed a monitor, choose **Add a monitor manually** on the local Monitors page. Enter the monitor's IPv4 address or hostname, then choose **Connect**. Home Air checks that the address is on your network and reads the serial, model, firmware and first reading through the Local API. The model determines whether the monitor is indoor or outdoor. Home Air reads one of each kind and does not replace a selected monitor through this form. The last working IP address stays in an owner-only file on this computer.

An optional AirGradient API token adds available earlier readings (up to 7 days) and access from a hosted server. The page links to AirGradient settings and shows a picture guide. The user pastes the token on that page, never in chat.

An accepted token stays saved if account matching or history loading needs recovery. The page lists actual account IDs when a choice is needed. Use the command it shows, such as `./homeair setup --indoor-id <id>`; never invent an ID. The command saves that monitor and, for a newly indoor-only home, selects an outdoor source if none is set. It then restarts/checks Home Air. Existing household choices and saved readings are kept.

### When browser setup is unavailable

Keep the supported command-line paths; do not add a second questionnaire. For a location the user has supplied, run `./homeair setup --address "<address or landmark with city>"`. This sends the entered text to komoot's Photon service. Exact coordinates remain in the local config; reverse/timezone lookup uses coordinates rounded to about 1 km. There is no autocomplete in the terminal. `--lat` and `--lon` accept coordinates the user supplied; never guess them. Use `--profiles toddler,asthma,sinus,over65,runner` with only the profiles the user requested, or `--profiles none`. CLI changes need `./homeair start` then `./homeair check`.

The legacy token page remains at `./homeair connect`; `./homeair connect --wait` reports when a token is saved. If the local page cannot open, the user can type the token into `.env` themselves, then run `./homeair start`. Never read or print that file. Hosted/container setup is prepared on the owner's computer; the hosted page cannot edit local settings or accept this token form.

### Offer the Home Air skill

After opening the page, run `./homeair skill status`. If the skill is not linked, offer to add it to the coding agents the command found. Ask once, using the question tool where available, with Yes and Not now. The page works without it. On yes, run `./homeair skill add`, then name the agents it reports and say: "Open a new session and ask: How is the air at home? Should I open a window before bed?" To remove it: `./homeair skill remove`.

Other assistants can use the existing MCP server at `http://localhost:<port>/mcp`; see [Connect your AI assistant](docs/agents.md). Optional pollen needs a separate key: [Pollen](docs/optional.md#pollen). Ask about deployment only when the user is ready; the app already runs on this computer.

## 5. On a home server or a hosted server

With the question tool, "Only this computer" goes first (the default):

> Where should Home Air run?
> 1. **Only this computer:** nothing more to do. You can close this window.
> 2. **A home server, with Docker:** reads your monitors on your Wi-Fi. The page opens on your home network only.
> 3. **On Railway, with remote access:** the page opens from anywhere, with no sign-in. Anyone with its address sees your readings. Needs your AirGradient API token.
> 4. **Another host that runs Docker** (Fly.io, Render, a rented server): they can build Home Air from its Dockerfile. Not tested on these hosts.
>
> Reply 1, 2, 3 or 4.

Also when the user asks later ("put Home Air online"). Before deploying, ask only what `./homeair status` lists as missing, one line each: the location (Your home → Location) and, for Railway, the token ("Home Air on Railway reads your monitors through AirGradient's Cloud API, so it needs your AirGradient API token", then Your home → Monitors).

- A home server: run `./homeair home-server` and pass on the two steps it prints. Don't offer to copy the folder over SSH; do more only if asked. Once Home Air runs there, if you can reach the server, run `./homeair check http://<the server>:8000`.
- Railway: [DEPLOYMENT.md](DEPLOYMENT.md#railway), with its one OK before anything changes on Railway. The location sent is rounded to about 1 km.
- Another host: the [Dockerfile](Dockerfile) and the variables DEPLOYMENT.md lists for Railway; not covered here.

Afterwards: "Home Air on Railway is at <the address>. Home Air on this computer still runs and starts at login. To turn it off: `./homeair stop` and `./homeair start-at-login off`." When the skill is added, run `./homeair skill add --url <the address>` and add "The Home Air skill now reads Home Air on Railway." Other AI assistants: [docs/agents.md](docs/agents.md).

## Commands for later

`./homeair help` lists the commands: `./homeair start` starts or restarts Home Air, `./homeair start-at-login on` (or `off`) starts it at each login (on a Mac, or Linux with systemd), and `./homeair status` shows what's done and what's left. To change the settings by hand, edit `config.toml` ([config.example.toml](config.example.toml)), then run `./homeair start`; keep a private copy of it, since it isn't in git. A missing reading: check that the monitor is online and set as indoor or outdoor in AirGradient. Optional extras: [pollen, road tracing, new profiles, the Vercel demo](docs/optional.md). To open the page from a phone at home: `HOST=0.0.0.0 ./homeair start-at-login on` (anyone on that Wi-Fi can then open it), then `http://<the computer's name>.local:5555` on the phone; to add it to the home screen: Share › Add to Home Screen (iPhone, Safari) or ⋮ › Install app (Android, Chrome).
