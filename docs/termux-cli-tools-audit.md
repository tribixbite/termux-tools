# CLI Tools Audit for Termux (2026-12-10)

Device: Samsung S25 Ultra (SM-S938U1), Android 15, aarch64
Termux: Node 24.9.0, Go 1.26.3, Python 3.13.13, Rust 1.95.0
RAM: 11.1 GB total, ~3.2 GB available at test time (~7 GB of swap in use)

## Results Summary

| Tool | Type | How it runs on Termux | Disk | 1 session (PSS) | 8 sessions est. |
|------|------|-----------------------|------|-----------------|-----------------|
| **fx** | Zig coding agent (Vercel Labs) | Native (static) | 7.7 MB | 6 MB | ~33 MB |
| **Pi** | AI coding agent | Native (Node) | 171 MB | ~110 MB | ~900 MB |
| **Hermes Agent** | AI agent (Nous Research) | Native (Python) | 886 MB | 68 MB† | ~550 MB† |
| **Amp** | AI coding agent (Sourcegraph) | glibc Bun binary: bun-termux or glibc-runner | 150 MB | 152 MB | ~1.2 GB |
| **OpenCode** | AI coding agent (Anomaly) | glibc Bun binary: bun-termux | 256 MB | ~410 MB‡ | ~1.2 GB‡ |
| **omp** | Coding agent + IDE (Oh My Pi) | glibc Bun binary: bun-termux or glibc-runner | 306 MB | 313 MB | ~2.5 GB |
| **OpenClaw** | AI assistant (OpenClaw Foundation) | glibc Node 24.22 (wrapper) | 648 MB | ~810 MB | ~6.5 GB |

† Hermes measured at its setup TUI, not a full agent session. Expect ~100-150 MB in use.
‡ OpenCode = ~120-150 MB per TUI plus ONE shared `serve --service` daemon (~210-290 MB) that
every TUI connects to. 8 sessions ≈ 8 × 122 + 212 MB.

Scope of testing: each tool was installed, started, and left idle in its TUI. For OpenCode and
OpenClaw no model turn was run (no provider configured), so tool execution inside an agent turn
is untested for those two.

## Launching glibc tools: avoid `glibc-runner` for anything taking arguments

`glibc-runner` (v2.0) ends with `exec ld.so $@` **unquoted**, so it splits arguments containing
spaces and glob-expands them: `glibc-runner node x.mjs "hello world"` delivers
`["hello","world"]`. It also prepends `$PREFIX/glibc/bin` (552 glibc builds of bash, coreutils,
…) to `PATH`, which leaks into every shell the tool spawns. It is fine for `--version`/no-arg
launches only.

Quoting-safe alternatives used here:

| Tool | Command |
|------|---------|
| Bun binaries (Amp, OpenCode, omp) | `env BUN_BINARY_PATH=<binary> ~/.bun/bin/bun-termux "$@"` |
| OpenCode | `~/.local/bin/opencode` (the line above) |
| OpenClaw | `~/.local/bin/openclaw` (exec's `ld.so` directly, see below) |

All three Bun binaries (OpenCode and Amp on Bun 1.4.4, omp on Bun 1.4.5) report `--version`
correctly through bun-termux. OpenCode and Amp share a BuildID because the BuildID belongs to the
Bun runtime they were compiled with.

## RAM Methodology

Measured in tmux panes (real PTY, 120×40). PSS read from `/proc/<pid>/smaps_rollup` after
10-25 s settle, summed over the tool's process tree. Shell overhead (~8 MB) excluded. 8-session
estimates use PSS × 8, adjusted where testing showed sharing (fx code pages; OpenCode's shared
server). PSS excludes swapped-out pages; with heavy swap in use, add `SwapPss` (it was 0-10 MB
for the processes re-measured). Single-instance PSS ≈ RSS is expected: PSS only drops below RSS
once a second process maps the same pages.

### Detailed RAM measurements

| Tool | Process RSS | Process PSS | Per-session marginal | × 8 total |
|------|-------------|-------------|----------------------|-----------|
| **fx** | 6.3 MB | 6.3 MB (5.1 MB w/2nd) | 4.2 MB | **33 MB** |
| **Pi** | 127 MB | ~110 MB est. | ~110 MB | **897 MB** |
| **Hermes** | 70 MB | 68 MB | 68 MB | **546 MB**† |
| **Amp** | 152 MB | 152 MB | 152 MB | **1216 MB** |
| **OpenCode** | TUI 154-159 MB, server 221 MB | TUI 121-150 MB, server 202-290 MB | ~122 MB | **~1190 MB** |
| **omp** | 314 MB | 313 MB | 313 MB | **2504 MB** |
| **OpenClaw** | 948 MB (tree) | main 714 MB + 3 workers 18/37/39 MB | ~810 MB | **~6480 MB** |

**fx** dual-instance test: 1st instance PSS drops 6.4→5.2 MB when the 2nd starts (5.2+4.2=9.4 MB
for two). Code pages of the static binary are shared via the page cache.

**OpenCode** dual-instance test: two TUIs (122 + 121 MB PSS) used one existing server
(202 MB PSS + 10 MB swapped). The server is daemonized (re-parented to init) and **keeps running
after the last TUI exits**: stop it with `pkill -9 -f 'bun-termux serve --service'`.

### Can this device run 8 sessions?

Available RAM: ~3.2 GB (fluctuates with other apps).

| Tool | 8 sessions | Fits in 3.2 GB? | Headroom / max |
|------|------------|-----------------|----------------|
| **fx** | 33 MB | Easily | 3.2 GB free |
| **Hermes** | 546 MB† | Yes | 2.7 GB free |
| **Pi** | 897 MB | Yes | 2.3 GB free |
| **OpenCode** | ~1.2 GB | Yes | 2.0 GB free |
| **Amp** | 1.2 GB | Yes, tight | 2.0 GB free |
| **omp** | 2.5 GB | Barely | 0.7 GB free, OOM risk |
| **OpenClaw** | 6.5 GB | No | ~3 sessions at most, with no headroom |

**Note**: these are idle figures. Active sessions with tool calls, LSP, file I/O, and
streaming model responses will add 20-50+ MB per session. Android LMK will start
killing background apps well before swap exhaustion.

## JS runtime performance: Termux Node vs glibc Node vs bun-termux

`node scripts/bench-js-runtimes.mts --rounds 7` runs the same workloads under each runtime
and reports medians. Rounds are interleaved so load drift hits all three alike. The box
was busy (load average 10.5 on 8 CPUs: 8 Claude Code sessions plus X11), so treat
differences under ~15% as noise.

| Test | node-bionic (Termux v24.9.0) | node-glibc (v24.22.3 via ld.so) | bun-termux (Bun 1.3.10) |
|---|---:|---:|---:|
| startup `-e 0` (spawn to exit) | 98.3 ms | 45.8 ms | 30.9 ms |
| json (100k objs x3) | 295.4 ms | 186.6 ms | 142.5 ms |
| regex (100k lines x5) | 28.8 ms | 22.2 ms | 22.5 ms |
| sort (1M floats) | 428.3 ms | 438.9 ms | 213.2 ms |
| sha256 (50k x 1 KB) | 92.8 ms | 58.0 ms | 38.5 ms |
| fib(32) | 21.7 ms | 21.5 ms | 13.1 ms |
| statSync (20k) | 30.1 ms | 25.7 ms | 32.1 ms |
| readFileSync 1 file (10k) | 59.4 ms | 50.4 ms | 42.4 ms |
| readdirSync `$PREFIX/bin` (200) | 141.3 ms | 137.8 ms | 107.0 ms |
| spawnSync `true` (per call) | 15.2 ms | 10.6 ms | 8.0 ms |
| RSS idle (MB) | 65.7 | 66.0 | 36.0 |

- **The wrappers cost little.** bun-termux's userland exec still starts Bun 3x faster
  than Termux's Node. Spawning through the shim's `execve` hook is the fastest of the three.
  `statSync` is the only test where the shim's interception shows: Bun is ~25% slower
  than glibc Node there.
- **glibc Node beats Termux's Node** on startup (2x), JSON (1.6x) and sha256 (1.6x),
  with the same RSS. This compares 24.22 with 24.9 as well as glibc with bionic, so
  the cause is not isolated.
- **Real CLI, same code:** Pi 1.9.0 `--version` (5 runs) took 284-403 ms on Termux Node
  and 177-255 ms on glibc Node. Pi does not run on Bun 1.3.10: undici's
  `webidl.util.markAsUncloneable is not a function`. Pi on glibc Node is untested beyond `--version`.
- **No other agent can be compared across runtimes.** OpenCode, Amp and omp are Bun
  single-file executables. OpenClaw needs `node:sqlite` (absent in Bun) and Node >=24.16
  (above Termux's 24.9).

## Detailed Findings

### fx 0.0.20 — tiny native coding agent (Vercel Labs)

- **Repo**: github.com/vercel-labs/fx (Zig, Apache-2.0)
- **Install**: `curl -fsSL https://fx.sh/setup.sh | bash` → installs to `~/.local/bin/fx`
- **Runs**: Natively — the binary is **statically linked** Zig, 7.7 MB
- **RAM**: 6 MB idle, 33 MB for 8 sessions (excellent code-page sharing)
- **Test**: `fx --version` → 0.0.20, full TUI with sessions, PR drafting, GitHub issues, MCP, skills, subagents, ACP
- **Notes**: Smallest binary and memory footprint by far. Experimental status. Supports Vercel AI Gateway, OpenAI, Gemini, Grok, Ollama, OpenRouter. Can build from source with Zig 0.17.1.

### Pi 1.9.0 — minimal extensible coding agent

- **Repo**: github.com/badlogic/pi-mono (TypeScript/Node, monorepo)
- **Install**: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` then `termux-fix-shebang $(which pi)`
- **Requires**: Node 22.19+ (we have 24.9.0)
- **Runs**: Natively via Node
- **RAM**: 127 MB RSS idle (V8 heap), ~900 MB for 8 sessions
- **Test**: `pi --version` → 1.9.0, full TUI with extensions, MCP, skills, themes, RPC
- **Notes**: Explicitly mentions Termux in its docs. Extensible with packages. The shebang `#!/usr/bin/env node` doesn't work on Termux without the fix. Supports print/JSON/RPC modes for scripting. omp (Oh My Pi) is a fork of this.

### Hermes Agent 0.23.6 canary — self-improving AI agent (Nous Research)

- **Repo**: github.com/NousResearch/hermes-agent (Python, MIT)
- **Install**: Dedicated Termux APT repo (canary channel) with signed packages. Installs bundled Python 3.14.6 and all deps.
- **Runs**: Natively via bundled Python
- **RAM**: 70 MB at setup TUI (PSS 68 MB), likely 100-150 MB in full session. ~550 MB for 8 sessions.
- **Test**: `hermes --version` works; `hermes doctor` passes SSL, SQLite, packages; full TUI/CLI/gateway
- **Notes**: Heaviest disk install (886 MB) but moderate RAM. Docs warn "Termux is currently broken" but it installed and ran. Features: memory/skills, multi-provider models, Telegram/Discord/Slack gateway, cron scheduler, subagents. The `stable` channel 404s, only `canary` available.

### Amp 0.0.1796875240 — AI coding agent (Sourcegraph)

- **Repo**: Not public (org: github.com/ampcode)
- **Install**: `curl -fsSL https://ampcode.com/install.sh | bash` (detects linux-arm64)
- **Runs**: Bun-compiled glibc binary. `~/.local/bin/amp` launcher (written by `scripts/install-bun-termux.sh`) runs `env BUN_BINARY_PATH=~/.amp/bin/amp ~/.bun/bin/bun-termux "$@"`. Amp's installer had made `~/.local/bin/amp` a symlink to the raw glibc binary, which doesn't start on Termux; an Amp self-update may recreate that symlink, and re-running the script restores the launcher. `glibc-runner ~/.amp/bin/amp` also starts it but splits arguments.
- **RAM**: 152 MB idle (PSS 152 MB). 1.2 GB for 8 sessions — feasible but tight with other apps.
- **Test**: Full CLI with orbs, login prompt, threads, services
- **Notes**: 150 MB binary. Closed-source. Needs Amp account. Supports self-hosted orbs and cloud execution.

### OpenCode 2.5.1 — open source AI coding agent (Anomaly)

- **Repo**: github.com/anomalyco/opencode (TypeScript/Bun, MIT, 232k stars)
- **Install**: `curl -fsSL https://opencode.ai/v2/install | bash` (detects linux-arm64)
- **Runs**: Via `bun-termux` from `~/git/bun-on-termux`, with `BUN_BINARY_PATH` naming the OpenCode binary
- **Wrapper**: `~/.local/bin/opencode`. bun-shim.so intercepts `execve`, so the `serve --service` child also gets the glibc loader. Under plain `glibc-runner` that child fails to start.
- **RAM**: ~122-150 MB per TUI + one shared server daemon (~210-290 MB). 8 sessions ≈ 1.2 GB.
- **Test**: Two concurrent TUIs started and attached to the same server; `--version` → 2.5.1. No model turn run.
- **Notes**: 256 MB binary. The npm package blocks `android-arm64`. The server daemon outlives the TUIs (see RAM section for how to stop it). `BUN_BINARY_PATH` stays set in OpenCode's environment; the `bun` wrapper unsets it, but a direct `bun-termux` call from inside an OpenCode tool shell would re-run OpenCode.

### omp 19.4.11 — coding agent with IDE wired in (Oh My Pi)

- **Repo**: github.com/can1357/oh-my-pi (Rust core + TypeScript, MIT)
- **Install**: `curl -fsSL https://omp.sh/install | sh` → installs to `~/.local/bin/omp`
- **Runs**: Bun-compiled glibc binary (Bun 1.4.5, Rust parts as native modules). `env BUN_BINARY_PATH=~/.local/bin/omp ~/.bun/bin/bun-termux` (quoting-safe); `glibc-runner ~/.local/bin/omp` also starts it but splits arguments.
- **RAM**: 314 MB idle (PSS 313 MB, almost all private heap). 2.5 GB for 8 sessions — **OOM risk on this device**.
- **Test**: Full TUI with model routing (--model, --smol, --slow, --plan), prewalk, goal mode, LSP/DAP integration
- **Notes**: 306 MB binary. Fork of Pi with 32+ built-in tools, 14 LSP operations, 28 DAP operations. Heaviest per-session memory of the Bun tools. Delta-patch self-updates.

### OpenClaw 2026.12.7 — multi-channel AI assistant (OpenClaw Foundation)

- **Repo**: github.com/openclaw/openclaw (TypeScript/Node, MIT, 501(c)(3))
- **Install**: `npm install -g openclaw@latest --ignore-scripts` (skips the Node >=24.16 engine gate and the lifecycle scripts). The skipped lifecycle leaves `.openclaw-lifecycle-lock` in the package dir; delete it once. OpenClaw does not recreate it on later runs.
- **Requires**: Node >=24.16 for `node:sqlite` without the TEXT-truncated-at-NUL bug (nodejs/node#61954). Termux ships 24.9; Termux's Node 24.16+ needs ICU 79, which pulls a broad pacman upgrade.
- **Runs**: Official glibc `node-v24.22.3-linux-arm64` (30 MB download, 118 MB binary) in `~/.local/lib/glibc-node/`. Install or reinstall everything below with `scripts/install-glibc-node-termux.sh` (sources in `scripts/glibc-node/`).
- **Wrapper**: `~/.local/bin/openclaw` runs `env -u LD_PRELOAD ld.so node-current --require fix-execpath.cjs --require android-ancestors.cjs openclaw.mjs "$@"`:
  - `ld.so` is exec'd directly rather than through `glibc-runner`, which would split arguments.
  - `fix-execpath.cjs`: under `ld.so`, `process.execPath` is the loader, so `child_process.fork()` would run `ld.so worker.js` ("invalid ELF header"). The preload points it at `glibc-node`, an 11 KB bionic userland-exec wrapper adapted from bun-termux, and forked workers re-enter glibc Node through it.
  - `android-ancestors.cjs`: OpenClaw refuses temp/log dirs under group-writable ancestors without the sticky bit, but exempts `platform === "android"`. Under glibc Node the platform is `linux`, so `/data`, `/data/data` and `/data/data/com.termux/files` (0771 by Android design) failed the check: "log directory unavailable; records dropped". The preload masks group-write on exactly those three dirs, including inside worker threads that set their own `execArgv`.
- **RAM**: ~810 MB PSS (main 714 MB with the gateway embedded + 3 forked workers 18-39 MB). 8 sessions = 6.5 GB; ~3 at most.
- **Test**: `openclaw chat` TUI reaches `local ready | idle` with all workers running under `glibc-node`; `openclaw status` runs clean and writes `~/.openclaw/logs/`. No model turn run (model shows `unknown`).
- **Why not simpler**: `glibc-node` as the *main* process still segfaults on `openclaw chat` (exit 139, re-tested after the wrapper rebuild) while forked workers run fine through it. `patchelf`-ing the glibc Node (incl. `glibc-runner -c`) segfaults. bun-termux's shim segfaults Node. Bun itself lacks `node:sqlite`, which OpenClaw requires.
- **Known gap**: `LD_PRELOAD` (Termux's `libtermux-exec.so`) must be removed for the glibc process. `fix-execpath.cjs` restores it for children, so shells OpenClaw spawns get termux-exec's shebang rewriting back. A script with a `#!/usr/bin/env …` or `/bin/sh` shebang exec'd *directly* by glibc Node (not through a shell) still fails.

## Recommendation Tiers

### Tier 1 — Native, production-ready
- **fx**: 7.7 MB static Zig binary. 6 MB/session, 33 MB for 8. The only tool that makes 8 concurrent sessions trivial. Experimental but functional.
- **Pi**: Node.js, ~110 MB/session. 8 sessions fit comfortably (~900 MB). Explicit Termux support.

### Tier 2 — Native with caveats
- **Hermes Agent**: 70-150 MB/session. 8 sessions ~550 MB-1.2 GB. Heaviest disk (886 MB) but moderate RAM. Dedicated Termux APT repo (canary-only). Best for multi-platform bot/agent/gateway workflows.

### Tier 3 — glibc Bun binaries via bun-termux, feasible
- **OpenCode**: ~122 MB per extra session plus one shared ~210 MB server; 8 sessions ≈ 1.2 GB. Remember the server daemon keeps running after you quit.
- **Amp**: 152 MB/session. 8 sessions ~1.2 GB. Closed-source, needs account.

### Tier 4 — glibc Bun binary, risky
- **omp**: 313 MB/session. 8 sessions = 2.5 GB — OOM risk on an 11 GB device running Android. Heaviest per-session memory despite being the most feature-rich (LSP/DAP/debugger).

### Tier 5 — Works, too heavy for multi-session
- **OpenClaw**: ~810 MB/session via glibc Node 24.22 and a three-part wrapper. ~3 sessions at most. Its strength is the gateway/multi-channel features, not parallel coding sessions.
