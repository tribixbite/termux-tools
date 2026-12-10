# kitesurf-mcp

An MCP server (stdio) that gives Claude Code agents a headless browser on this Android/Termux
device. It runs [Kitesurf](https://github.com/cloudflare/kitesurf), Cloudflare's experimental
browser engine (Blitz, Stylo, Boa and Vello compiled to wasm, on `workerd`), and drives it over
CDP with puppeteer-core. It complements the CFC bridge (`mcp__cfc-bridge__*`), which drives the
real Edge Canary on the phone.

| | kitesurf | cfc-bridge |
| --- | --- | --- |
| Browser | Kitesurf engine, headless, local process | Edge Canary on the phone screen |
| Needs the phone UI / foreground | no | yes |
| Logged-in sessions, extensions | no (fresh profile per MCP connection) | yes |
| Fidelity | partial engine; good on static, server-rendered and common React pages | full Chromium |
| Memory | ~330 MB idle, ~750 MB after several heavy pages | Edge itself |

## How it runs on Termux

Two parts, both installed by `kitesurf install` into `~/.local/share/kitesurf`
(`KITESURF_HOME`):

1. **Engine bundle**: the prebuilt `/opt/kitesurf` from the official
   `ghcr.io/cloudflare/kitesurf` linux/arm64 image (about 50 MB), fetched from the registry API
   and extracted with tar. No Docker. Blobs are verified against their digests. The image's
   workerd config hard-codes `/opt/kitesurf/public`; a rewritten copy,
   `config.termux.capnp`, points at the extracted directory.
2. **workerd without tcmalloc**: the official linux-arm64 workerd aborts at start on Android
   (`MmapAligned() failed ... TCMalloc assumes a 48-bit virtual address space`): Android GKI
   kernels have a 39-bit address space ([cloudflare/workerd#5020](https://github.com/cloudflare/workerd/issues/5020)).
   We use the unmodified upstream workerd built with `use_tcmalloc=False` from
   [pdragun/workerd-no-tcmalloc](https://github.com/pdragun/workerd-no-tcmalloc) releases
   (built by a public GitHub Actions workflow from the upstream tag; the SHA-256 is checked
   against the release's checksum file). It is a glibc binary and runs through `grun`
   (glibc-runner) with `LD_PRELOAD` removed.

The engine is started detached, listens on `127.0.0.1:8787`, and outlives the MCP server, so
several agents can share it. Each MCP server holds its own CDP connection; Kitesurf scopes tabs
and cookies to a connection, so agents do not see each other's tabs.

Requirements: `pkg install glibc-runner` (provides `grun`), `tar`, bun.

## Commands

```bash
cd ~/git/termux-tools/kitesurf-mcp
bun install                                   # once (inside Claude Code: env -u BUN_BINARY_PATH bun install)

alias kitesurf='env -u BUN_BINARY_PATH bun ~/git/termux-tools/kitesurf-mcp/bin/kitesurf.ts'
kitesurf install          # fetch engine bundle (image tag, default latest) + matching workerd
kitesurf start            # start on :8787 (installs first if needed); --port N, --boa, --allow-private-network
kitesurf status           # JSON: healthy, pid, version, manifest; exit 1 when down
kitesurf logs 50          # engine log tail
kitesurf stop             # SIGKILL the engine on that port
```

`--boa` runs CDP evaluation and page `eval` on Boa, as on Cloudflare. The default is V8
(`KITESURF_NATIVE_EVAL=1`, the Docker image's default): faster and more compatible.

Health check by hand: `http://127.0.0.1:8787/health`, CDP discovery at `/json/version`, browser
endpoint `ws://127.0.0.1:8787/devtools/browser` (usable by any puppeteer/playwright client).

## Register with Claude Code

Registered for all projects (user scope) since 2026-12-03 with:

```bash
claude mcp add kitesurf -s user -- \
  /data/data/com.termux/files/usr/bin/env -u BUN_BINARY_PATH -u LD_PRELOAD \
  /data/data/com.termux/files/home/.bun/bin/bun \
  /data/data/com.termux/files/home/git/termux-tools/kitesurf-mcp/src/server.ts
```

`-u BUN_BINARY_PATH` is required: Claude Code is a bun single-file executable and exports
`BUN_BINARY_PATH`, which would make the `bun` wrapper re-run Claude Code instead of bun.
Optional environment (`-e KEY=VALUE`): `KITESURF_PORT`, `KITESURF_AUTOSTART=0`,
`KITESURF_NATIVE_EVAL=0`, `KITESURF_ALLOW_PRIVATE_NETWORK=1`, `KITESURF_HOME`,
`KITESURF_IDLE_STOP_MIN` (default 10, `0` = never; see below).

## Idle shutdown and memory

Every Claude Code session starts its own server; they share one engine per port. The engine
holds 300-750 MB and Kitesurf keeps a client's tabs for as long as its CDP socket is open, so
before this an engine stayed up for days after its last use (723 MB, mostly swap, on
2026-12-09), which is the memory pressure that gets Edge killed in the background.

`src/idle.ts`: each server touches a lease (`run/clients-<port>/<pid>`) on every tool call and
checks once a minute. After `KITESURF_IDLE_STOP_MIN` minutes without a call it disconnects
(dropping its tabs) and removes the lease. When no live server has a newer lease and the engine
was started more than that long ago, any server stops the engine, so an engine left behind by
killed sessions is stopped by the next session's server. The next tool call starts it again
(a few seconds). An engine started by hand with `kitesurf start` is stopped the same way once
idle; set `KITESURF_IDLE_STOP_MIN=0` in the servers' environment to keep it.

Also: the engine is found by its `--socket-addr` in `/proc` when the pid file is stale (a lost
start race left one pointing at a dead pid, so `stop` could not stop the engine); its log is
moved to `.log.1` at start once over 4 MB; puppeteer-core is loaded on first use, so a session
that never browses costs ~79 MB instead of ~93 MB.

## Tools

| Tool | Purpose |
| --- | --- |
| `kitesurf_status`, `kitesurf_start`, `kitesurf_stop`, `kitesurf_install` | engine lifecycle (other tools auto-start it) |
| `navigate` | URL (https assumed), or `back` / `forward` / `reload`; returns URL, title, HTTP status |
| `get_page_text` | `document.body.innerText` |
| `read_page` | indented outline with `[ref=eN]` ids; `filter: "interactive"` for actionable elements only |
| `find` | elements whose text, label, placeholder, name or id contain a query, with refs |
| `click` | by CSS selector, ref, or x/y; button and double click |
| `type`, `press_key` | key events; `type` can focus a selector/ref, clear it, and press a submit key |
| `scroll` | wheel delta or scroll a ref into view |
| `javascript` | evaluate an expression, promises awaited, JSON result |
| `screenshot` | PNG (JPEG if PNG > 4 MB); viewport or full page; every side < 2000 px (full pages are cut at 1999 px); returns the path, `inline: true` also returns the image |
| `set_viewport` | viewport size, sides 1..1999 (default 1280x720) |
| `console_messages` | console output and uncaught errors per tab |
| `tabs_list`, `tab_new`, `tab_select`, `tab_close` | tabs of this connection |

Tool calls are serialized per server, so a client that sends calls in parallel still sees them
in order.

## Tests

```bash
env -u BUN_BINARY_PATH bun test/e2e.ts         # MCP over stdio: 19 checks on example.com and TodoMVC React
env -u BUN_BINARY_PATH bun test/idle.ts        # idle shutdown with two servers, 6 s idle, port 8799
env -u BUN_BINARY_PATH bun test/fidelity.ts https://news.ycombinator.com/ https://en.wikipedia.org/wiki/Kite
node node_modules/typescript/bin/tsc --noEmit -p .   # typecheck (TypeScript 5.9: 7.x has no android binary)
```

Screenshots from the tests land in `~/.local/share/kitesurf/screenshots/`.

## Limits

- Kitesurf is a proof of concept. Observed working (2026-12-03, engine 2026.11.15): example.com
  (its script-built content), Hacker News, Wikipedia, GitHub repository pages, BBC News, react.dev,
  TodoMVC React (typing, Enter, checkbox clicks). Expect gaps on sites that need features
  Kitesurf has not implemented (see upstream AGENTS.md); check with `get_page_text` or a
  screenshot rather than assuming.
- No logged-in sessions; cookies and tabs end with the MCP server's connection.
- `navigator.userAgent` is `Kitesurf/0.0.1`; HTTP requests send a Chrome 145 UA string.
- Page JavaScript runs in workerd, which is not a hardened sandbox. Do not use it for untrusted
  sites you would not run locally. Private-network requests from public pages are blocked unless
  `KITESURF_ALLOW_PRIVATE_NETWORK=1`.
- The engine bundle comes from the latest image tag, which lags kitesurf `main`. The no-tcmalloc
  workerd releases can lag the version the engine pins (2026.11.15 pins 1.20261123.1; the newest
  available build was 1.20261116.1, which runs it).
- No network request log tool and no PDF tool yet (`Page.printToPDF` works through CDP if needed).
