# Setup

Home Air is ready when `./homeair setup` prints its local address and reports `Live OK` or `Nothing is read yet`. No monitor found is not an installation failure.

**For coding agents.** Run the commands on the user's computer. Steps 1–3 ask nothing, and the browser collects the home settings, so do not ask those questions again in chat. Don't edit app code, read or print `.env`, ask for keys in chat, or commit private settings. Get approval before changing a live service or account.

## 1. Get Home Air

Use macOS or Linux, or WSL on Windows. In a cloud sandbox (Claude Code on the web or Codex cloud), stop and ask the user to run setup on their computer. For development in a sandbox, see [AGENTS.md](AGENTS.md#run).

For a new install, run this from the folder where you want `homeair/`:

```bash
git clone https://github.com/sguyon/homeair.git && cd homeair
```

Already installed? Use the existing Home Air folder and skip the clone. If you're an agent, use the location the user named or the folder they opened you in. Reuse a Home Air checkout in that location, including an existing `homeair/` subfolder. When no new location was requested, you can also reuse the checkout linked by the Home Air skill. Use the chosen Home Air folder for every command below.

## 2. Run the setup command

```bash
./homeair setup
```

The command looks for AirGradient monitors on Wi-Fi, keeps existing settings, and starts Home Air. On macOS, choose **Allow** if `uv` asks for local network access. Agents should allow at least 150 seconds for the command, including permission prompts. If sandbox permissions are required, request them once for setup.

Use the address it prints, including the port. If setup reports a problem, follow the printed fix and rerun the command. Home Air starts at login where supported. If it can't, run `./homeair start` after restarting the computer.

On WSL, Wi-Fi discovery and manual monitor entry aren't available. Use the optional AirGradient API token to read monitors through the account.

## 3. Open the setup page

The command opens `/setup` for a new or unfinished home and the dashboard for a home already set up. If the browser doesn't open, use the printed address. Agents should give the user that link and the Home Air folder.

Do not repeat these forms as chat questions. The browser saves changes as you go. You can resume unfinished setup at the printed address with `/setup` at the end.

## 4. Your home

The page has three optional steps:

1. **Location.** Search for an address or landmark, such as **1475 Broadway, New York** or **Times Square, New York**, or choose **Use my location**. This adds local conditions and the road map. [Location privacy](docs/roads.md#privacy)
2. **Profiles.** Choose the people and equipment that match your home.
3. **Monitors.** Check the monitors Home Air found. On the local page, **Add a monitor manually** takes a monitor's IP address or hostname. It doesn't replace an existing monitor of that kind. **Skip** opens the dashboard even if no monitor is connected.

An optional AirGradient API token adds up to seven days of available history and is needed for a hosted server. Paste it on the page, never in chat. If the account has several matching monitors, use the ID and command shown. Never invent a monitor ID.

### When browser setup is unavailable

Run `./homeair setup --address "<address or landmark with city>"` only with a location the user supplied. The lookup sends that text to Photon. Use `--lat` and `--lon` only with supplied coordinates, and `--profiles` with the requested profile IDs (or `none`). Run `./homeair start` and `./homeair check` after CLI changes.

`./homeair connect` opens the local token form. `./homeair connect --wait` checks whether the token was saved. If the page cannot open, the owner can enter the token in `.env` themselves and restart Home Air.

### Optional AI access

After setup, an agent can check `./homeair skill status` and offer to run `./homeair skill add` if needed. The app works without the skill. [Connect an AI assistant](docs/agents.md)

## 5. On a home server or a hosted server

Home Air already runs on this computer. Continue only if the user wants to move it to another computer or add remote access.

- **Docker on a home server.** Run `./homeair home-server` and pass on the two steps it prints. Don't offer to copy the folder over SSH.
- **Railway.** Add the AirGradient API token on the local Monitors page first. Follow [DEPLOYMENT.md](DEPLOYMENT.md#railway) and get approval before changing the service. The hosted page has no sign-in.
- After moving Home Air, verify the printed address with `./homeair check <url>`. To point the skill at that installation, use `./homeair skill add --url <url>`.

## Commands for later

`./homeair start` starts or restarts Home Air. `./homeair status` shows what's ready. `./homeair stop` stops Home Air started from the terminal. Use `./homeair start-at-login on` or `./homeair start-at-login off` to control what happens at sign-in. See `./homeair help` for all commands.
