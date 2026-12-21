---
name: cfc-edge-bridge
description: "Use when installing, building, releasing or debugging the CFC bridge itself in termux-tools: claude-chrome-bridge.ts, the claude-chrome-android npm package, the edge-claude-ext MV2 extension and its sideloading, the MCP relay, CDP/background-tab handling."
---

# Claude in Chrome (CFC) — Edge Android Bridge

Browser automation on Android Edge Canary via the CFC MCP tools (`mcp__cfc-bridge__*`). Covers the WebSocket bridge, MV2 extension, sideloading, MCP relay, and platform limitations.

## Architecture

```
Claude Code CLI
    ↕ stdio (MCP protocol)
cli.js --mcp  (bridge/dist/cli.js)
    ↕ HTTP POST /tool
claude-chrome-bridge.ts  (WebSocket server on ws://127.0.0.1:18963)
    ↕ WebSocket (JSON)
Edge Android extension  (MV2 background page, background.js)
    ↕ chrome.runtime.connect persistent port
Content script  (content.js, isolated world)
    ↕ DOM access
Web page
```

**Two MCP paths coexist:**
- `mcp__cfc-bridge__*` — our relay: Claude Code → `cli.js --mcp` (stdio) → HTTP POST → bridge → extension. Registered via `claude mcp add`.
- `mcp__claude-in-chrome__*` — built-in CC dynamic MCP: Claude Code → Unix socket → native host → bridge → extension. Auto-registered by Claude Code.

Both work. Our `--mcp` relay is more reliable (no native host crash bugs).

## Key Files

| File | Purpose |
|------|---------|
| `claude-chrome-bridge.ts` | WebSocket bridge server (~2000 lines), spawns native host |
| `bridge/src/cli.ts` | npm package entry — `--mcp` relay, `--setup`, `--stop`, `--version` |
| `bridge/dist/cli.js` | CJS bundle (~240KB), the actual binary Claude Code spawns |
| `edge-claude-ext/manifest.json` | MV2 manifest (version is single source of truth) |
| `edge-claude-ext/background.js` | Background page: WS client, tool dispatch, FIFO queue |
| `edge-claude-ext/content.js` | Content script: DOM reads, click, form input, accessibility tree |
| `edge-claude-ext/popup.html` | Diagnostics popup UI |
| `scripts/build-crx.js` | CRX3 build (Node, uses `crx3` package) |
| `edge-fix/scripts/push-extension.sh` | Push unpacked extension to device via ADB |

## Setup

### 0. Provision a target device (Edge + extension + flags + CDP)

`edge-fix/setup-cfc-device.sh <adb-serial>` installs the slimmed **split** 154
build (dark-theme-safe — never the merged APK), pushes the unpacked extension to
`/data/local/tmp/cfc-ext`, writes the command-line flags (`--load-extension` +
max V8/GPU memory + telemetry DNS null-routing), and sets `debug_app` so Edge
reads them. debuggable=true in the build exposes `chrome_devtools_remote` (CDP).
A device's extension connects to a bridge on **its own** `localhost:18963`; to
use one host bridge for a remote device, `adb reverse tcp:18963 tcp:18963` on
that device (the bridge drives one Edge's CDP at a time).

### 1. Register MCP server (one-time)

```bash
claude mcp add --transport stdio --scope user cfc-bridge -- \
    node ~/git/termux-tools/bridge/dist/cli.js --mcp
```

This goes into `~/.claude.json`. NOT `settings.json` — that path is not read for MCP spawning.

### 2. Start the bridge

The bridge is typically started by operad as a managed session. Manual start:

```bash
nohup bun ~/git/termux-tools/claude-chrome-bridge.ts > $PREFIX/tmp/bridge.log 2>&1 &
```

Verify:
```bash
curl -s http://127.0.0.1:18963/health | python3 -m json.tool
# Expected: {"status":"ok","version":"1.13.1","clients":1,"cdp":{"state":"connected",...,"background":{...}}}
```

Check the extension Edge actually loaded (its background page over CDP), not only the files on disk:
`chrome.runtime.getManifest().version`. Edge re-reads the unpacked files on
`chrome.runtime.reload()`, but **a changed manifest (e.g. a version bump) only registers after an
Edge restart** — until then `getManifest()` reports an older version while the new scripts run.

### 3. Push extension to device

The extension is sideloaded via `--load-extension` Chrome flag, NOT via CRX install (CRX install on Android Edge is unreliable — downloads as file, doesn't trigger install).

```bash
bash ~/git/termux-tools/edge-fix/scripts/push-extension.sh
```

This pushes unpacked extension files to `/data/local/tmp/cfc-ext/`. Edge reads them via the `--load-extension=/data/local/tmp/cfc-ext` flag in `command-line-flags.list`.

After pushing, force-stop and relaunch Edge:
```bash
adb shell am force-stop com.microsoft.emmx.canary
adb shell am start -n com.microsoft.emmx.canary/com.google.android.apps.chrome.IntentDispatcher \
    -a android.intent.action.VIEW -d "https://example.com"
```

### 4. Verify connection

```bash
curl -s http://127.0.0.1:18963/health
# clients: 1 means extension is connected
```

## Extension Details

### MV2 (not MV3)

Edge Android MV3 is broken for sideloaded extensions — service workers never start in CDP targets. MV2 background pages work fine (uBlock, Dark Reader are both MV2).

Key MV2 differences from MV3:
- `manifest_version: 2`, `scripts` not `service_worker`
- `browser_action` not `action`
- `host_permissions` merged into `permissions`
- Explicit `"storage"` permission required (MV3 inferred it)
- `chrome.tabs.executeScript(tabId, {file:...}, callback)` not `chrome.scripting.executeScript()`

### Background page connect() race

On Edge Android, `connect()` called synchronously at script load silently fails (WebSocket never created, no error). Fix: `setTimeout(connect, 1000)` + `onStartup`/`onInstalled` listeners as backup.

### FIFO tool queue

Bridge `/tool` endpoint queues concurrent requests from multiple MCP instances (7+ CC sessions). Extension processes one tool at a time, queue drains in order. This prevents race conditions from parallel tool calls.

## Available Tools

| Tool | Status | Method |
|------|--------|--------|
| `navigate` | Full | `chrome.tabs.update` + load wait |
| `read_page` | Full | Accessibility tree via content script DOM traversal |
| `get_page_text` | Full | Full page text extraction |
| `find` | Full | Text/role/attribute search with relevance scoring |
| `form_input` | Full | Native setter + input/change events (React/Vue compatible) |
| `computer` (click) | Full | `dispatchEvent` MouseEvent at coordinates |
| `computer` (type) | Full | KeyboardEvent + value append |
| `computer` (scroll) | Full | `window.scrollBy` / `element.scrollIntoView` |
| `javascript_tool` | Full | `<script>`-tag MAIN-world injection + `postMessage` bridge; DOM-property fallback when page CSP blocks inline script |
| `tabs_context_mcp` | Full | `chrome.tabs.query` |
| `tabs_create_mcp` | Full | `chrome.tabs.create` |
| `read_console_messages` | Full | Intercepted console log buffer |
| `read_network_requests` | Full | Intercepted network request log |
| `computer` (screenshot) | Partial | `captureVisibleTab` may fail on mobile |
| `shortcuts_list` | Full | List available keyboard shortcuts |
| `shortcuts_execute` | Full | Execute keyboard shortcut |
| `gif_creator` | Full | Create animated GIF from screenshots |
| `upload_image` | Full | Upload image to page file input |
| `resize_window` | Full | Resize browser viewport |
| `switch_browser` | Full | Switch between browser tabs |
| `update_plan` | Full | Update plan state |

### javascript_tool execution (Android Edge)

`chrome.scripting.executeScript({world:"MAIN"})` hangs indefinitely on Android Edge.
Extension v1.11.0+ instead:

1. Appends a `<script>` element with inline `textContent` to the page — this runs
   synchronously in the page's MAIN world and can access page-scoped variables,
   call page functions, and mutate the DOM.
2. The injected IIFE posts its return value back via `window.postMessage`
   (type `cfc-main-result`, content-script listener filters on `event.source === window`
   and a per-call UUID). Promise return values are awaited before posting.
3. A 5s timeout converts silent CSP blocks into a descriptive error.

When the page's CSP disallows inline scripts (strict `script-src`), MAIN-world
injection fails and the content script falls back to a restricted DOM-property
evaluator that handles these patterns without eval:

- Global properties: `document.title`, `document.URL`, `location.href`
- Element reads: `document.getElementById('x').textContent`
- Collection length: `document.querySelectorAll('sel').length`
- Body content: `document.body.innerText`
- Window properties: `window.innerWidth`, `window.scrollY`
- Arithmetic: `1+1`, `(10 - 3) * 2`
- Literals: `true`, `false`, `null`, `"hello"`

Results must be structured-clone-compatible (no functions, DOM nodes, or cyclic
refs cross the `postMessage` boundary).

## CRX Build

```bash
cd ~/git/termux-tools
bun install        # first time only
bun run build:crx  # outputs dist/claude-code-bridge-vX.Y.Z.crx
```

The CRX is primarily for distribution. On-device, use `push-extension.sh` for sideloading.

### Version management

- `edge-claude-ext/manifest.json` `version` field is the **single source of truth**
- Bridge reads version from manifest at startup
- Bump version before building a new CRX
- CRX filename includes version: `claude-code-bridge-vX.Y.Z.crx`

## npm Package

The `bridge/` directory publishes as `claude-chrome-android` on npm.

```bash
cd ~/git/termux-tools/bridge
bun run build      # esbuild → dist/cli.js (~240KB CJS) + dist/crx (~39KB)
```

CLI modes:
- `node dist/cli.js` — start bridge (default)
- `node dist/cli.js --mcp` — MCP relay over stdio (spawned by Claude Code)
- `node dist/cli.js --setup` — register MCP server + install CRX
- `node dist/cli.js --stop` — stop bridge
- `node dist/cli.js --version` — print version

## Diagnostics

### Bridge health

```bash
curl -s http://127.0.0.1:18963/health
```

Returns: status, version, nativeHost (bool), clients count, uptime, lastTool.

### Bridge logs

```bash
tail -f $PREFIX/tmp/bridge.log
```

### Extension popup

Open the extension popup (if accessible) for:
- **Dashboard:** connection state, stats, uptime
- **Tests:** self-test suite (WS, health, tabs, navigate, js_exec, read_page)
- **Logs:** ring buffer of last 200 bridge messages
- **Tabs:** MCP tab group info

### Dashboard CFC card

The operad dashboard (port 18970) shows a CFC card with:
- Live uptime counter (1s tick)
- CDP badge (on/off)
- lastTool name when bridge exposes it

## Troubleshooting

### Extension not connecting (clients: 0)

```bash
# 1. Verify bridge is running
curl -s http://127.0.0.1:18963/health

# 2. Re-push extension files
bash ~/git/termux-tools/edge-fix/scripts/push-extension.sh

# 3. Force-stop and relaunch Edge (picks up --load-extension flag)
adb shell am force-stop com.microsoft.emmx.canary
adb shell am start -n com.microsoft.emmx.canary/com.google.android.apps.chrome.IntentDispatcher \
    -a android.intent.action.VIEW -d "https://example.com"
```

### Tools timing out

First check `/health` → `cdp.background` and the bridge log (each `/tool` call logs its
outcome and duration). Since bridge 1.7.0 a timeout is no longer the expected symptom of
background trouble; see "Edge in the background" below. Otherwise navigate to a new page to
reset the content script port; the per-tab queue may be stuck behind a hung request.

## Edge in the background (bridge 1.7.0+)

Three separate layers stop page work while Edge is not the foreground app:

| Layer | Symptom | Handling |
|---|---|---|
| Android cached-apps freezer (`cgroup.freeze=1` on `:sandboxed_process` renderers, ~40–60 s after Edge leaves the front) | every CDP call and content-script tool hangs, even sync `document.title` | `thawRenderers()`: `cmd activity unfreeze --sticky` on each new renderer, swept before tools (≤ every 10 s) |
| Edge freezes the hidden page itself (Page Lifecycle `freeze`, often ~45–110 s; not every tab) | sync CDP answers; timers, MessageChannel, content-script messages never run | `ensurePageAwake()`: MessageChannel probe (1.5 s), then `Page.bringToFront` + refocus of the previous app. Skipped (tool fails in ~2 s with the reason) when the screen is off, locked, in a call, within 5 s of the last wake, or `BRIDGE_WAKE_FROZEN_TABS=0` |
| Ordinary hidden-tab throttling | timers ~1/min, no `requestAnimationFrame` | input results carry a "tab hidden" note; re-read the page |

Not fixable by flags: `Page.setWebLifecycleState active`, `StopInBackground`,
`IntensiveWakeUpThrottling`, `--disable-background-timer-throttling`,
`--disable-renderer-backgrounding` and `--disable-features=EdgeSleepingTabs` were all tested
against a no-flag control (2026-11-27) and changed nothing.

Restoring the user's app after a wake or screenshot (1.7.1+): the bridge records the top task's
ROOT package (`topResumedActivity` → task id → its `intent=… cmp=` in `dumpsys activity recents`)
and relaunches it with `monkey -p <pkg> -c android.intent.category.LAUNCHER 1`, which resumes the
existing task. `am start -n <focused activity>` alone fails for activities hosted in another
app's task (a Chrome web app's `SameTaskWebApkActivity` lives in the
`org.chromium.webapk.<id>` task) and left Edge in front.

Testing these: reproduce the OS freezer with `cmd activity freeze --sticky <renderer pid>`;
create two tabs so the first is hidden and poll it with a MessageChannel round trip to see Edge's
freeze; probe pages through `ws://127.0.0.1:9223/devtools/page/<json id>` (a second client's
browser-level `Target.attachToTarget` gets a session but no replies). `/json/list` keeps stale rows
for closed tabs; `Target.getTargets` lists only live ones (the bridge uses the latter).

### "Content port disconnected" errors

Content script lost connection to background page. Navigating or refreshing re-establishes automatically.

### Bridge crashes on startup

Check for port conflict:
```bash
curl -s http://127.0.0.1:18963/health  # another instance running?
pkill -f claude-chrome-bridge           # kill stale process
```

### MCP tools not appearing in Claude Code

Verify MCP registration:
```bash
cat ~/.claude.json | python3 -c "import sys,json; print(json.dumps(json.load(sys.stdin).get('mcpServers',{}), indent=2))"
```

Should show `cfc-bridge` entry. If missing:
```bash
claude mcp add --transport stdio --scope user cfc-bridge -- \
    node ~/git/termux-tools/bridge/dist/cli.js --mcp
```

### Native host errors in built-in CFC

The built-in `claude-in-chrome` MCP has known crash bugs (`[...MB,"inherit"]` null spread, hardcoded `/tmp/`). Our `--mcp` relay avoids these entirely. If `mcp__claude-in-chrome__*` tools fail, use `mcp__cfc-bridge__*` instead.

## Key Gotchas

- **MCP config location**: `settings.json` `mcpServers` is NOT read for spawning. Must be in `~/.claude.json` (via `claude mcp add`) or `.mcp.json` (project scope).
- **Native host manifest**: `~/.config/chromium/NativeMessagingHosts/com.anthropic.claude_code.json` — auto-created by CC, points to `cli.js --chrome-native-host`.
- **Edge popup → tab**: `chrome.tabs.create()` dies when popup closes. Use `chrome.tabs.update()` on active tab instead.
- **Persistent port messaging**: `chrome.tabs.sendMessage` corrupts after 2-3 calls on Android Edge. Extension uses `chrome.runtime.connect` persistent ports with exponential backoff reconnection.
- **Edge IntentDispatcher**: Use `com.google.android.apps.chrome.IntentDispatcher` (not `com.microsoft.ruby.Main`) for VIEW intents.
- **Playwright MCP on Termux**: `process.platform === "android"` under Node.js causes Playwright to reject the platform. Use `bun` to run the MCP server — bun reports `process.platform === "linux"`.
- **Delegate browser tools to subagents**: `browser_evaluate` and `browser_snapshot` return full page snapshots (~50-70KB). Always delegate to subagents with focused prompts to avoid wasting main context tokens.

### Extension wedges permanently if a tab closes mid-tool (2026-09-02)

If a tab is closed (by Edge/Android) while a `navigate`/`get_page_text` is in flight, the
MV2 background page's FIFO `busy` flag never clears. Symptom: `/health` reports
`clients: 1` and the bridge logs `HTTP /tool: ... busy=false pending=0` for every request,
but the extension NEVER replies — *every* tool times out, including `tabs_context_mcp`
with `tab=0`.

- **Restarting the bridge does NOT fix it.** The stuck state lives in the extension; the
  WS reconnects within ~4s and stays just as wedged.
- **Only a full Edge restart clears it.** On this device that needs a human: `am force-stop`
  is `SecurityException: requires android.permission.FORCE_STOP_PACKAGES` from the Termux
  uid (10364), there is no root (`su` is the Termux stub), and `adb` on this box points at a
  *different* device (Pixel 8 Pro) — verify with `adb shell getprop ro.product.model` vs
  local `getprop ro.product.model` (SM-S938U1) before trying to force-stop over adb.
- Ask the user to swipe-kill Edge Canary, then relaunch with `am start`.

**Avoidance:** stay on ONE long-lived tab for a whole scrape run. Do not use a second tab
that has been idle (its content script is stale — `navigate` to it times out and that
first timeout is what jams the queue for everything after it).

### linkedin.com blocks `javascript_tool` entirely (strict CSP)

LinkedIn's `script-src` has no `unsafe-eval` and no wildcard, so MAIN-world `<script>`
injection fails and only the restricted DOM-property fallback works (`document.title`,
`location.href`, `querySelectorAll(...).length`). Consequences:

- The Voyager REST API via `fetch()` from the page is **not** reachable — no `/voyager/api/*`
  shortcuts, no bulk JSON.
- Every CSP failure returns the full ~1.5k-token policy string in the error. Do not probe
  with `javascript_tool` on LinkedIn; use `get_page_text` / `read_page` instead.
- `read_page` with `filter: "interactive"` is the way to recover `href`s (profile URLs,
  and the `/mwlite/messaging/compose/?recipient=<URN>` + `/mwlite/connections/shared?vieweeId=<id>`
  links that expose a member's URN / numeric id).

## DevTools socket ownership and stuck starts (2026-12-20)

- Chrome and Edge can both serve `chrome_devtools_remote` (plain or `_<pid>`). `CdpManager.connect()`
  accepts an endpoint only if `/json/version` reports `Android-Package: com.microsoft.emmx.canary`
  (`fetchEdgeVersion`); before that, the bridge attached to Chrome whenever the user had it open and
  `javascript_tool` failed with "no target found".
- `restoreExtension()`: Edge running but no extension after `EXTENSION_RECONNECT_WAIT_MS` is treated
  like Edge not running: if the phone is awake, unlocked and not in a call, Edge is started through
  its launcher intent (`startViaLauncher`, never `monkey`, which changes the rotation lock) and the
  previous app is resumed.
- One PID-check timer: `startReconnectTimer()` is a no-op while `pidCheckTimer` runs (previously
  every reconnect attempt ran twice).
- Live log: `$PREFIX/tmp/bridge.log`.
