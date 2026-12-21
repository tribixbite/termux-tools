# claude-chrome-android

Browser bridge for Claude Code on Android — connects the Claude Code CLI in Termux to Chrome/Edge via WebSocket + MCP.

## Quick Start

```bash
# In Termux — one-time setup:
npx claude-chrome-android --setup

# Start the bridge (must be running BEFORE opening Claude Code):
npx claude-chrome-android

# Then open a Claude Code session — browser tools are available as mcp__cfc-bridge__*
```

## Requirements

- Android device with [Termux](https://termux.dev)
- Chrome or Edge browser with the Claude Code Bridge extension
- Node.js 18+ or Bun

## Usage

```bash
claude-chrome-android              # start the bridge server
claude-chrome-android --mcp        # MCP server mode (spawned by Claude Code)
claude-chrome-android --stop       # stop a running bridge
claude-chrome-android --setup      # full setup: MCP + url-opener + Edge/extension
claude-chrome-android --setup-edge # browser-side only: install Edge, patch, sideload extension
claude-chrome-android --version    # show version
claude-chrome-android --help       # show help
```

## How It Works

1. The bridge runs a WebSocket server on `ws://127.0.0.1:18963`
2. The browser extension connects and relays page content to Claude Code
3. Claude Code spawns `--mcp` as a thin MCP relay per session (~5MB)
4. Multiple Claude Code sessions share one bridge via a FIFO tool queue

```
Claude Code session 1 ─→ cli.js --mcp ─┐
Claude Code session 2 ─→ cli.js --mcp ─┤─→ HTTP POST /tool ─→ bridge (WS) ─→ extension
Claude Code session N ─→ cli.js --mcp ─┘
```

## Setup Details

`--setup` performs three steps:

1. **Registers MCP server** in `~/.claude/settings.json` as `cfc-bridge` — Claude Code spawns `cli.js --mcp` per session
2. **Creates `~/bin/termux-url-opener`** — handles `cfcbridge://start` URLs to auto-start the bridge
3. **Installs CRX extension** — serves the bundled CRX over HTTP and opens Edge for installation (requires ADB)

## First-run setup

The bridge is only useful once a privacy-patched Edge with the CFC extension is
running. The **first time you run `claude-chrome-android` in a terminal**, if
the browser side isn't wired up it walks you through setup before starting the
bridge — so a bare `bunx claude-chrome-android` is enough to get going. You can
re-run just the browser-side setup any time with `--setup-edge`.

Setup checks each piece over ADB and offers to fix what's missing:

- **ADB device connected** — required for everything below
- **Edge installed** — detects Canary/Dev/Beta/stable; if absent it opens the
  Play Store listing for Edge Canary via deeplink so it's one tap to install
  (Play has no silent-install API), then waits and re-checks
- **Edge privacy-patched** — heuristic: the `AD_ID` tracking permission is stripped;
  if not, offers to build + install a patched Edge from your installed copy via
  `edge-fix/build-from-device.sh` (no data wipe on re-sign)
- **CFC extension sideloaded** — files in `/data/local/tmp/cfc-ext` + `--load-extension` flag set
- **Extension connected to bridge** — live WebSocket client count from `/health`

It never silently installs base Edge (no Play/APKMirror API — you tap Install)
and never touches the signing keystore. Non-interactive launches (e.g. spawned
by `termux-url-opener`) skip the prompts and just print a one-line hint.

## Codex user configuration

Codex uses the existing stdio relay without running `--setup`. Configure
`~/.codex/config.toml` (absolute Termux paths avoid inherited PATH problems):

```toml
[mcp_servers.cfc-bridge]
command = "/data/data/com.termux/files/usr/bin/node"
args = ["/data/data/com.termux/files/home/git/termux-tools/bridge/dist/cli.js", "--mcp"]
startup_timeout_sec = 15
tool_timeout_sec = 60
```

Verification on 2026-09-05: relay 1.5.1 initialized, advertised 18 tools, and
read `tabs_context_mcp` from the running bridge 1.12.1 with one extension client.
An initial browser request timed out; a subsequent end-to-end request succeeded.
Browser focus and tabs were not changed. CDP reported disconnected, so this
checks the extension relay, not every CDP-dependent tool.

<!-- TODO: Fix cmdSetup registration: it currently writes ~/.claude/settings.json,
which the project specification documents as the wrong MCP registration file.
Use the explicit Codex configuration above; do not run --setup for Codex. -->

### Rechecked with Codex 0.157.1 (2026-09-27)

The user configuration had changed to HTTP `http://127.0.0.1:18963/mcp`, but its
local daemon was down, so CFC tools were absent from the session. Started the
existing built daemon with Node and restored the stdio configuration above;
stdio discovery works without a connected browser. The existing HTTP transport
also passed initialization and advertised 18 tools when the daemon was running.
Both configured stdio servers then initialized successfully: CFC advertised 18
tools and PAL 9.8.2 advertised 18 tools; no provider inference was needed.
A read-only `tabs_context_mcp` call succeeded through the live Edge Canary
extension after an initial disconnect. Starting app focus was restored afterward.
The extension disconnected again when Edge stopped/backgrounded; open Edge for
browser calls. Restart Codex to load the changed MCP transport. Existing bridge
source/build edits were preserved and were not included in this documentation
commit. No new daemon boot service was installed.

<!-- TODO: Verify CFC daemon startup and extension connection across backgrounding
and device reboot; tool registration is verified, persistent availability is not. -->

## PAL alongside CFC (2026-09-05)

The sibling `../pal-mcp-server` clone already matched upstream HEAD `7afc7c1`
and latest release 9.8.2. Codex now launches its existing
`.pal_venv/bin/python` with the absolute `server.py` path, replacing the uvx Git
installation and invalid non-Termux PATH override. No system packages changed.
User credentials remain in private configuration, never in this repository.

PAL's existing model registries now include Astra (`gpt-6-astra`), Sol
(`gpt-5.6-sol`), Gemini Pro (`gemini-3.1-pro-preview`), Gemini Flash
(`gemini-3.8-flash`), and Fable (`anthropic/claude-fable-5.1`). Both Codex and
PAL's private `.env` select `astra` by default and restrict provider lists to
these five models. OpenAI uses Responses; Fable uses OpenRouter. Gemini aliases
are `pro3.1` and `flash3.8`; upstream historical aliases remain unchanged.

Both MCP servers initialized through their configured commands; PAL advertised
exactly five models and all five answered synthetic chat requests from an empty
temporary directory with no files, images, or conversation history attached.
Model metadata was loaded through PAL's typed registry classes. The existing
cryptography 46.0.5 wheel produces a platform warning from `pip check`, but its
native SHA-256 operation and the HTTPS model calls work. No runtime dependency
upgrade was needed. Test-only pytest packages were added to PAL's virtualenv.

## Important

The bridge **must be running before** starting a Claude Code session. MCP tools are registered at session startup — if the bridge is down, the tools won't appear.

## Extension

The bridge serves the CRX at `http://127.0.0.1:18963/ext/crx` — open this URL in Edge to install or update the extension.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BRIDGE_PORT` | `18963` | WebSocket/HTTP server port |
| `BRIDGE_URL` | `http://127.0.0.1:18963` | Bridge URL for MCP relay |
| `BRIDGE_TOKEN` | *(empty)* | Optional shared secret for auth |
| `BRIDGE_LOG_LEVEL` | `info` | debug, info, warn, error |
| `CDP_PORT` | `9223` | ADB forward port for Chrome DevTools Protocol |
| `BRIDGE_ADB_SERIAL` | *(this phone)* | adb serial of the device to automate. Unset, the bridge picks the attached device whose `boot_id` matches the phone it runs on, then the first one running Edge Canary |
| `BRIDGE_WAKE_FROZEN_TABS` | `1` | `0` makes tools fail fast on a tab Edge has frozen instead of briefly showing Edge to wake it |
| `BRIDGE_RELAUNCH_EDGE` | `1` | `0` answers `503` when Android has killed Edge, instead of starting it again (Edge shows for ~2 s, then the previous app returns) |

## Working while Edge is in the background

Tools keep working when another app (Termux, a game, anything) is in front.
Android and Edge get in the way in four ways, and the bridge handles each:

1. **Android freezes Edge's tab processes** about 40–60 s after Edge leaves the
   foreground. Before each tool the bridge exempts new ones with
   `cmd activity unfreeze --sticky` over adb (once per process, at most every 10 s).
2. **Edge freezes some hidden pages itself**, often within a couple of minutes.
   Such a page still answers synchronous `javascript_tool` code but runs no timers,
   promises or extension page tools. The bridge checks the target page first and,
   if it is frozen, wakes it: Edge shows for about a second, then the app you were
   using comes back. It does not wake while the screen is off, the phone is
   locked or a call is active, nor more than once every 5 s. In those cases (or
   with `BRIDGE_WAKE_FROZEN_TABS=0`) page tools fail in about 2 s with the reason,
   instead of timing out after 30 s.
3. **Hidden tabs are throttled**: timers fire about once a minute and
   `requestAnimationFrame` never fires. Click and scroll results on a hidden tab
   say so; re-read the page before relying on what the input changed.
4. **Android kills Edge under memory pressure.** About 40 s after Edge leaves the
   foreground its browser process is cached (`oom_score_adj` 900–910), the first
   thing the low-memory killer takes when a build or a long Claude session needs
   memory. The extension and the DevTools socket go with it. A tool call that
   finds no extension waits up to 15 s for a still-running Edge to reconnect; if
   Edge is gone it starts Edge, brings back the previous app once Edge's process
   is up (~2 s on screen), and waits up to 30 s for the extension. Same limits as
   a wake (screen on, unlocked, no call), at most once every 30 s; otherwise the
   `503` names the reason. `BRIDGE_RELAUNCH_EDGE=0` turns this off.

Screenshots have to bring Edge forward to render a frame; the previously
focused app is restored afterwards. `GET /health` reports these layers under
`cdp.background` (renderers exempted, frozen pages found, wakes, skipped wakes
and the last reason).

## Changelog

### Unreleased

- The bridge no longer attaches its DevTools connection to Chrome. Chrome also serves the `chrome_devtools_remote` socket while it is open, and the bridge took whichever answered, so `javascript_tool` failed with "no target found" for Edge's tabs. It now accepts only Edge's endpoint
- When Edge is running but the extension never connects (Edge restarted with the screen off, or Android started it in the background), the next tool call brings Edge forward for about 2 s and returns to the previous app, as it already did when Edge was not running. Same rules: never with the screen off, the phone locked or a call active
- Relaunching Edge no longer uses `monkey`, which changes the rotation lock
- Reconnect attempts no longer run twice every 30 s

### 1.8.1

- Tools keep working with the screen off on a non-debuggable Edge. Android's freezer froze Edge's main process there (the extension's connection and the DevTools socket live in it), so after a few minutes with the screen off every tool timed out until Edge was opened again. The freezer sweep before each tool now exempts every Edge process, not only the tab renderers. Screenshots still need the screen on

### 1.8.0

- `--setup` installs adb (`android-tools`) when it is missing, connects it to the phone itself (`adb connect 127.0.0.1:5555`, waits for the "Allow USB debugging" prompt, and in a terminal walks through Wireless debugging pairing and pins port 5555), and picks this phone when several devices are listed
- `--setup` registers the MCP server with `claude mcp add --scope user` (`~/.claude.json`). It used to write `~/.claude/settings.json`, which Claude Code does not read for MCP servers, so on a fresh install the tools never appeared; that stale entry is removed
- GrapheneOS: Edge ignores the flags file there, so `--setup` copies the packaged CRX to Download and prints Edge's "Extension install by crx" steps instead of sideloading
- The bridge no longer crashes at startup when adb is not installed
- Without Claude Code's npm `cli.js` (a native install, e.g. via `ccx`), the native host is skipped with one log line instead of being respawned every 2 s; a native host that keeps exiting backs off up to 5 minutes. Tools work through HTTP `/tool`
- A screenshot with Edge in the background and CDP unable to capture brings Edge forward with `am start`, captures, and returns to the previous app (not with the screen off, locked or in a call). A non-debuggable Edge can stop answering on its DevTools socket while backgrounded
- Returning to the previous app no longer uses `monkey`, which changed the rotation lock
- Extension 1.14.1: GIF frames are released after export or after 5 minutes
- A tool call that finds no extension connected now recovers instead of failing at once: it waits for a still-running Edge to reconnect, or starts Edge again when Android has killed it in the background (see "Working while Edge is in the background", item 4). The `503` now carries the reason. `/health` counts relaunches in `cdp.background.edgeRelaunches`
- The MCP relay waits 70 s for a tool (was 35 s) so it outlasts a relaunch plus the bridge's own 30 s tool timeout
- `navigate` (extension 1.14.0) no longer waits for the load event alone. It returns once the new page is past DOMContentLoaded and quiet: no script or fetch/XHR request younger than 5 s in flight and no change in the DOM's size for 1 s (0.4 s after the load event). Images, iframes and beacons don't count, so a hanging ad no longer holds it for 15 s; a fetch a script starts after DOMContentLoaded does. A `#fragment` navigation returns on the load event. The 15 s cap is unchanged

### 1.7.1

- After waking a tab or taking a screenshot, the bridge brings back the task that was in front through its root package's launcher intent. Starting the focused activity by component left Edge on top of apps that run inside another app's task, such as a Chrome web app
- Bundles `ws` 8.23.0 (fixes GHSA-96hv-2xvq-fx4p memory-exhaustion DoS and GHSA-58qx-3vcg-4xpx uninitialised-memory disclosure in the bridge's WebSocket server); builds with esbuild 0.28; drops the unused `@anthropic-ai/claude-code` dev dependency
- The package now ships its MIT `LICENSE`
- Extension 1.13.1: the CRX contains only the files Edge loads (no store listing, privacy or tester notes); built with crx3 2.0

### 1.7.0

- Tools work while Edge is not the foreground app: Edge's renderer processes are exempted from Android's cached-apps freezer; tabs Edge froze itself are detected and woken (screen on, unlocked, no call; refocuses the previous app), or fail in ~2 s with the reason (`BRIDGE_WAKE_FROZEN_TABS=0`)
- Tab ids always resolve to their own tab: an unknown URL is refreshed from the extension instead of falling back to the first page, and duplicate URLs prefer an unclaimed target
- Screenshots restore the previously focused app after `Page.bringToFront`; the adb screencap fallback refuses to capture another app
- adb device choice prefers the phone the bridge runs on (`boot_id` match) when several devices are attached
- Per-tool outcome and duration in the bridge log; background-layer counters in `/health`
- Extension 1.13.0: page requests no longer wait on a throttled timer, page-script waits fit inside the 30 s tool timeout, tab-less tools skip the per-tab queue, `navigate` reports a load that did not finish

### 1.6.0

### 1.6.0

- Direct Streamable-HTTP MCP transport on the bridge daemon (`POST /mcp`, stateless, origin/host checked, optional `BRIDGE_TOKEN` bearer auth) so Codex and other MCP clients connect without a per-session relay subprocess; the stdio relay (`--mcp`) answers `ping` and negotiates protocol version 2025-03-26
- Tool results from the extension are normalised to standard MCP content blocks (`{type:"image", mimeType, data}`), nested extension errors surface as `isError`, and the relay timeout outlasts the bridge's 30 s queue timeout so a late reply is never delivered to a different client
- Screenshots are scaled below 2000 px per axis and 4 MB before they leave the bridge
- Pressure, tilt and twist pen strokes via CDP `Input.dispatchMouseEvent` (`pen_stroke` tool); verified to deliver trusted PointerEvents on Edge Canary
- Extension 1.12.1: tap-to-remove element zapper with a Reveal action for blur/opacity paywalls, operad dashboard token on daemon bridge-launch calls, extension startup and share-fallback repairs
- `--setup-edge` pins a single ADB serial even when a stale offline device is listed
- Bridge sources are now typechecked (`npm run typecheck`, also in CI)

### 1.5.1

- Fix setup-edge probes failing with "more than one device/emulator" when multiple ADB devices are listed (e.g. a stale offline one): resolve and pin a single serial (`ADB_SERIAL`/`BRIDGE_ADB_SERIAL`, else the sole online device) on every adb call; status output shows the targeted serial

### 1.5.0

- First-run setup: `claude-chrome-android` in a terminal now walks through Edge/extension setup before starting the bridge when the browser side isn't wired up
- Add `--setup-edge` (alias `--doctor`): probes ADB, Edge install, privacy-patch status (AD_ID stripped), extension sideload, and live bridge connection, and offers to fix each
- Install Edge Canary via Play Store deeplink when missing; offer the `build-from-device.sh` privacy-patch build (no data wipe on re-sign)
- Stop publishing the CRX signing key (`dist/edge-claude-ext.pem`) and stale versioned CRX builds to npm via `files` allowlist negation

### 1.2.2

- Fix CDP pending commands hanging on WebSocket close (reject immediately)
- Fix unhandled rejection in native host stdout/stderr readers
- Add `typeof data.id === "number"` guard for CDP message handler
- Add `MAX_PENDING_PORT_REQUESTS` (100) size cap in extension
- Add 60s max recording duration for GIF creator
- Add WeakMap reverse index for O(1) element ref lookup in content script
- Bump extension to v1.9.1

### 1.2.1

- Fix watchdog socket deletion cascade
- Tighten path traversal check, fix FD leak
- Validate JS runtime before launching in url-opener

### 1.1.0

- Initial npm release with MCP server, FIFO queue, multi-session support

## License

MIT

### Validation completion (2026-09-05)

PAL's final non-integration suite passed: **866 passed, 4 skipped, 16 deselected**
with two AsyncMock warnings. Scoped mypy passed the four updated test files.
The expanded Gemini catalog changes automatic fast/balanced selection to 3.8
Flash; test expectations were updated after the original-catalog comparison
passed all 61 tests in the affected files.

Gemini currently uses provider-default thinking. PAL's legacy numeric
thinking-budget controls are not enabled for these Gemini 3.x entries.
<!-- TODO: Add tested Gemini 3.x thinking-level mapping in PAL. -->

## Pressure-sensitive pen strokes

`pen_stroke` sends trusted Chromium pen events with per-sample pressure, tilt X/Y,
barrel rotation, and timing. Start the bridge with an explicit device:

```sh
BRIDGE_ADB_SERIAL=192.168.0.190:39351 node bridge/dist/cli.js
```

Refresh `tabs_context_mcp` and pass a unique `tabId`, or supply an exact CDP page
`targetId`. Coordinates are viewport CSS pixels, not physical screen pixels.

```json
{"targetId":"CDP_PAGE_TARGET_ID","points":[
  {"x":120,"y":180,"pressure":0.15,"tiltX":-30,"tiltY":15,"twist":20,"timeMs":0},
  {"x":180,"y":190,"pressure":0.85,"tiltX":30,"tiltY":10,"twist":60,"timeMs":100}
]}
```

The same payload is accepted by `POST /pen-stroke` on the local bridge. When
`BRIDGE_TOKEN` is configured, send `Authorization: Bearer <token>`. The MCP relay
forwards its configured token automatically. Reconnect MCP clients to discover
the new tool; the browser extension does not need reinstalling.

Limits: 1–512 samples, pressure 0–1, tilt −90…90 degrees, twist 0–359 degrees,
nondecreasing `timeMs` up to 20,000. Omitted tilt/twist default to zero; omitted
times default to sample index × 8 ms. Strokes are validated before input, reject
overlapping pen requests, and attempt zero-pressure release after failures.
A failed stroke can be partially painted: inspect before retrying. Closed or
ambiguous targets fail; pen input never falls back to the first page or a mouse.
This is browser input, not Android-wide S Pen emulation.
