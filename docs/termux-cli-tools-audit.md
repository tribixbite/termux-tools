# CLI Tools Audit for Termux (2026-12-10)

Device: Samsung S25 Ultra (SM-S938U1), Android 15, aarch64
Termux: Node 24.9.0, Go 1.26.3, Python 3.13.13, Rust 1.95.0
RAM: 11.1 GB total, ~3.2 GB available at test time

## Results Summary

| Tool | Type | Runs on Termux | Disk | 1 session RSS | 8 sessions est. |
|------|------|----------------|------|---------------|-----------------|
| **fx** | Zig coding agent (Vercel) | Native (static) | 7.7 MB | 6 MB | ~33 MB |
| **Pi** | AI coding agent | Native (Node) | 171 MB | 127 MB | ~900 MB |
| **Hermes Agent** | AI agent (Nous Research) | Native (Python) | 886 MB | 70 MB† | ~600 MB† |
| **omp** | Coding agent + IDE (Oh My Pi) | glibc-runner | 306 MB | 314 MB | ~2.5 GB |
| **Amp** | AI coding agent (Sourcegraph) | glibc-runner | 150 MB | 152 MB | ~1.2 GB |
| **OpenCode** | AI coding agent (Anomaly) | bun-termux | 256 MB | 416 MB‡ | ~3.3 GB |
| **OpenClaw** | AI assistant (OpenClaw Foundation) | glibc Node 24.22 | 648 MB | 812 MB | ~6.5 GB |

† Hermes measured at setup TUI, not full agent session. Expect ~100-150 MB in actual use.
‡ OpenCode: 150 MB TUI + 290 MB server subprocess (spawned lazily on first session).

## RAM Methodology

Measured via tmux panes (real PTY, 120×40). RSS and PSS read from `/proc/<pid>/status`
and `/proc/<pid>/smaps_rollup` after 10-12 seconds settle time. Shell overhead (~8 MB)
excluded from tool-only figures. 8-session estimates use PSS × 8, adjusted for shared
code pages where dual-instance testing showed sharing (fx: 1.3 MB shared between instances).

### Detailed RAM measurements

| Tool | Process RSS | Process PSS | Shared code est. | Per-session marginal | × 8 total |
|------|-------------|-------------|-------------------|---------------------|-----------|
| **fx** | 6.3 MB | 6.3 MB (5.1 MB w/2nd) | ~1.3 MB | 4.2 MB | **33 MB** |
| **Pi** | 127 MB | ~110 MB est. | ~17 MB (node binary) | ~110 MB | **897 MB** |
| **Hermes** | 70 MB | 68 MB | ~2 MB | 68 MB | **546 MB**† |
| **omp** | 314 MB | 313 MB | <1 MB | 313 MB | **2504 MB** |
| **Amp** | 152 MB | 152 MB | <1 MB | 152 MB | **1216 MB** |
| **OpenCode** | 477 MB (tree) | 416 MB | <1 MB | 416 MB | **3328 MB** |
| **OpenClaw** | 948 MB (tree) | 812 MB | <1 MB | 812 MB | **6498 MB** |

**fx** dual-instance test confirmed: 1st instance PSS drops 6.4→5.2 MB when 2nd starts (5.2+4.2=9.4 MB
for two, vs 6.4 MB for one). Code pages of the static binary mmap and share via page cache.

**omp and Amp** PSS ≈ RSS because glibc-runner's ld.so maps the binary uniquely per invocation;
the glibc shared libraries themselves (~5 MB) would share across instances but are dwarfed by the
Bun/Rust heap.

### Can this device run 8 sessions?

Available RAM: ~3.2 GB (fluctuates with other apps).

| Tool | 8 sessions | Fits in 3.2 GB? | Headroom |
|------|------------|-----------------|----------|
| **fx** | 33 MB | Easily | 3.2 GB free |
| **Pi** | 897 MB | Yes | 2.3 GB free |
| **Hermes** | 546 MB† | Yes | 2.7 GB free |
| **Amp** | 1.2 GB | Tight | 2.0 GB free |
| **omp** | 2.5 GB | Barely | 0.7 GB free — OOM risk |
| **OpenCode** | 3.3 GB | No | OOM — 1-2 sessions max |
| **OpenClaw** | 6.5 GB | No | OOM — 1 session only |

**Note**: these are idle figures. Active sessions with tool calls, LSP, file I/O, and
streaming model responses will add 20-50+ MB per session. Android LMK will start
killing background apps well before swap exhaustion.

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
- **RAM**: 127 MB idle (V8 heap), ~900 MB for 8 sessions
- **Test**: `pi --version` → 1.9.0, full TUI with extensions, MCP, skills, themes, RPC
- **Notes**: Explicitly mentions Termux in its docs. Extensible with packages. The shebang `#!/usr/bin/env node` doesn't work on Termux without the fix. Supports print/JSON/RPC modes for scripting. omp (Oh My Pi) is a fork of this.

### Hermes Agent 0.23.6 canary — self-improving AI agent (Nous Research)

- **Repo**: github.com/NousResearch/hermes-agent (Python, MIT)
- **Install**: Dedicated Termux APT repo (canary channel) with signed packages. Installs bundled Python 3.14.6 and all deps.
- **Runs**: Natively via bundled Python
- **RAM**: 70 MB at setup TUI (PSS 68 MB), likely 100-150 MB in full session. ~600 MB for 8 sessions.
- **Test**: `hermes --version` works; `hermes doctor` passes SSL, SQLite, packages; full TUI/CLI/gateway
- **Notes**: Heaviest disk install (886 MB) but moderate RAM. Docs warn "Termux is currently broken" but it installed and ran. Features: memory/skills, multi-provider models, Telegram/Discord/Slack gateway, cron scheduler, subagents. The `stable` channel 404s, only `canary` available.

### OpenClaw 2026.12.7 — multi-channel AI assistant (OpenClaw Foundation)

- **Repo**: github.com/openclaw/openclaw (TypeScript/Node, MIT, 501(c)(3))
- **Install**: `npm install -g openclaw@latest --ignore-scripts` then run postinstall with glibc Node
- **Requires**: Node >=24.16.0 (system Node 24.9 is too old; workaround uses glibc Node 24.22)
- **Runs**: Via `glibc-runner` + glibc Node 24.22.3 (linux-arm64) + process.execPath override
- **RAM**: 812 MB PSS (4 processes: main gateway 735 MB + 3 workers ~25-40 MB each). Too heavy for 8 sessions (6.5 GB). 1-2 sessions feasible.
- **Test**: Full TUI with `openclaw chat`, shows `local ready | idle`, status bar functional
- **Wrapper**: `~/.local/bin/openclaw` — uses `glibc-runner` to invoke glibc Node 24.22 with `--require fix-execpath.cjs` to override `process.execPath` from `ld.so` to the userland-exec wrapper (`glibc-node`). Without the override, `child_process.fork()` tries `execve(ld.so, worker.js)` → "invalid ELF header".
- **Notes**: 648 MB on disk. Gateway architecture (Discord/iMessage/Slack/Telegram/WhatsApp). The glibc Node 24.22 binary (30 MB download) provides `node:sqlite` with the NUL bug fixed. Patchelf on the glibc Node segfaults (V8 JIT sensitivity), so it cannot run directly — must go through ld.so. Upgrading system Node to 24.16+ would simplify this but requires ICU 79 (cascading upgrade of 8+ packages).

### omp 19.4.11 — coding agent with IDE wired in (Oh My Pi)

- **Repo**: github.com/can1357/oh-my-pi (~80k lines Rust core + TypeScript, MIT)
- **Install**: `curl -fsSL https://omp.sh/install | sh` → installs to `~/.local/bin/omp`
- **Runs**: Via `glibc-runner ~/.local/bin/omp` — dynamically linked to glibc
- **RAM**: 314 MB idle (PSS 313 MB — nearly all private Rust heap). 2.5 GB for 8 sessions — **OOM risk on this device**.
- **Test**: Full TUI with model routing (--model, --smol, --slow, --plan), prewalk, goal mode, LSP/DAP integration
- **Notes**: 306 MB binary. Fork of Pi with 32+ built-in tools, 14 LSP operations, 28 DAP operations. Heaviest per-session memory. Delta-patch self-updates.

### OpenCode 2.5.1 — open source AI coding agent (Anomaly)

- **Repo**: github.com/anomalyco/opencode (TypeScript/Bun, MIT, 232k stars)
- **Install**: `curl -fsSL https://opencode.ai/v2/install | bash` (detects linux-arm64)
- **Runs**: Via `bun-termux` (from bun-on-termux) with `BUN_BINARY_PATH` override
- **RAM**: 416 MB PSS (TUI 150 MB + server `serve --service` 290 MB). 8 sessions = 3.3 GB — won't fit; 2-3 sessions feasible.
- **Test**: Full TUI, server subprocess spawns and stays alive, version 2.5.1
- **Wrapper**: `~/.local/bin/opencode` — sets `BUN_BINARY_PATH=~/.opencode/bin/opencode` and invokes `bun-termux`. The bun-shim.so intercepts `execve`, so the server subprocess inherits the glibc environment. Plain `glibc-runner` fails because child processes don't inherit the ld.so setup.
- **Notes**: 256 MB binary (Bun-compiled, same BuildID as Amp). The npm package blocks `android-arm64`. The `bun-termux` approach works because OpenCode is a Bun binary — the shim is designed for Bun's execution model.

### Amp 0.0.1796875240 — AI coding agent (Sourcegraph)

- **Repo**: Not public (org: github.com/ampcode)
- **Install**: `curl -fsSL https://ampcode.com/install.sh | bash` (detects linux-arm64)
- **Runs**: Via `glibc-runner ~/.amp/bin/amp` — dynamically linked to glibc
- **RAM**: 152 MB idle (PSS 152 MB). 1.2 GB for 8 sessions — feasible but tight with other apps.
- **Test**: Full CLI with orbs, login prompt, threads, services
- **Notes**: 150 MB binary. Closed-source. Needs Amp account. Supports self-hosted orbs and cloud execution.

## Recommendation Tiers

### Tier 1 — Native, production-ready
- **fx**: 7.7 MB static Zig binary. 6 MB/session, 33 MB for 8. The only tool that makes 8 concurrent sessions trivial. Experimental but functional.
- **Pi**: Node.js, 127 MB/session. 8 sessions fit comfortably (~900 MB). Explicit Termux support.

### Tier 2 — Native with caveats
- **Hermes Agent**: 70-150 MB/session. 8 sessions ~600 MB-1.2 GB. Heaviest disk (886 MB) but moderate RAM. Dedicated Termux APT repo (canary-only). Best for multi-platform bot/agent/gateway workflows.

### Tier 3 — Requires glibc-runner, feasible
- **Amp**: 152 MB/session. 8 sessions ~1.2 GB. Fits with headroom. Closed-source, needs account.

### Tier 4 — Requires glibc-runner, risky
- **omp**: 314 MB/session. 8 sessions = 2.5 GB — OOM risk on an 11 GB device running Android. Heaviest per-session memory despite being the most feature-rich (LSP/DAP/debugger).

### Tier 5 — Works but too heavy for multi-session
- **OpenCode**: 416 MB/session via bun-termux. 2-3 sessions max on this device. Full agent sessions functional.
- **OpenClaw**: 812 MB/session via glibc Node 24.22. 1-2 sessions only. Heaviest tool tested. Best for its gateway/multi-channel features, not parallel sessions.
