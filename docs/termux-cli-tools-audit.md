# CLI Tools Audit for Termux (2026-12-10)

Device: Samsung S25 Ultra (SM-S938U1), Android 15, aarch64
Termux: Node 24.9.0, Go 1.26.3, Python 3.13.13, Rust 1.95.0

## Results Summary

| Tool | Type | Runs on Termux | Method | Disk | Verdict |
|------|------|----------------|--------|------|---------|
| **fx** | JSON viewer | Native | `go install` / pacman | 21 MB | Best fit |
| **Oh My Posh** | Prompt theme | Native | Static binary from GitHub releases | 14 MB | Best fit |
| **Pi** | AI coding agent | Native | `npm install -g` + `termux-fix-shebang` | 171 MB | Works well |
| **Hermes Agent** | AI agent | Native | Dedicated Termux APT repo (canary) | 886 MB | Works, heavy |
| **OpenClaw** | AI assistant | Native | `npm install -g --ignore-scripts` | 648 MB | Works with caveats |
| **OpenCode** | AI coding agent | glibc-runner | curl install script | 256 MB | Works, needs wrapper |
| **Amp** | AI coding agent | glibc-runner | curl install script | 150 MB | Works, needs wrapper |

## Detailed Findings

### fx 40.0.2 — JSON terminal viewer & processor

- **Repo**: github.com/antonmedv/fx (Go, MIT, 20.7k stars)
- **Install**: `go install github.com/antonmedv/fx@latest` (builds natively on android/arm64)
- **Also in**: Termux pacman repo (`pacman -S fx`, v40.0.1 — mirrors were 403 at test time)
- **Runs**: Natively, no wrappers needed
- **Test**: `echo '{"hello":"world"}' | fx .` renders formatted JSON; JS expressions work (`fx '.filter(x => x > 2)'`)
- **Notes**: Pure Go, statically linked. Zero friction. Also installable via npm but Go is cleaner.

### Oh My Posh 33.4.2 — prompt theme engine

- **Repo**: github.com/JanDeDobbeleer/oh-my-posh (Go, MIT, 23.9k stars)
- **Install**: Download `posh-linux-arm64` from GitHub releases; `go install` fails (needs Go 1.27, we have 1.26)
- **Also in**: Termux pacman repo (`pacman -S oh-my-posh`, v32.0.0 — mirrors were 403 at test time)
- **Runs**: Natively — the release binary is **statically linked** Go
- **Test**: `oh-my-posh print primary` renders full ANSI prompt with git info, segments, Nerd Font glyphs
- **Notes**: Cross-platform prompt renderer for bash/zsh/fish/etc. No runtime dependencies.

### Pi 1.9.0 — minimal extensible coding agent

- **Repo**: github.com/badlogic/pi-mono (TypeScript/Node, monorepo)
- **Install**: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` then `termux-fix-shebang $(which pi)`
- **Requires**: Node 22.19+ (we have 24.9.0)
- **Runs**: Natively via Node
- **Test**: `pi --version` → 1.9.0, `pi --help` shows full CLI with extensions, MCP, skills, themes, RPC
- **Notes**: Explicitly mentions Termux in its docs. Extensible with packages. Lightweight (171 MB). The shebang `#!/usr/bin/env node` doesn't work on Termux without the fix. Supports print/JSON/RPC modes for scripting.

### Hermes Agent 0.23.6 canary — self-improving AI agent (Nous Research)

- **Repo**: github.com/NousResearch/hermes-agent (Python, MIT)
- **Install**: Dedicated Termux APT repo (canary channel) with signed packages. Installs bundled Python 3.14.6 and all deps.
- **Runs**: Natively via bundled Python
- **Test**: `hermes --version` works; `hermes doctor` passes SSL, SQLite, packages; full TUI/CLI/gateway
- **Notes**: Heaviest install (886 MB). Docs warn "Termux is currently broken" but it installed and ran. Features: memory/skills system, multi-provider models, Telegram/Discord/Slack gateway, cron scheduler, subagents. The `stable` channel 404s, only `canary` available. No browser tool without `pkg install chromium`.

### OpenClaw 2026.12.7 — multi-channel AI assistant (OpenClaw Foundation)

- **Repo**: github.com/openclaw/openclaw (TypeScript/Node, MIT, 501(c)(3))
- **Install**: `npm install -g openclaw@latest --ignore-scripts` (bypasses Node >=24.16 version gate)
- **Requires**: Node >=24.16.0 <25 || >=26.1.0 (we have 24.9.0 — below minimum)
- **Runs**: Via `node $PREFIX/lib/node_modules/openclaw/openclaw.mjs`
- **Test**: Shows version, warns "unsupported Node (24.9.0); diagnostics may show truncated text"
- **Notes**: 648 MB on disk. Runs but officially unsupported on this Node version. Gateway architecture connects to Discord/iMessage/Slack/Telegram/WhatsApp and 20+ channels. Uses pnpm for source builds. Some features may malfunction on the older Node.

### OpenCode 2.5.1 — open source AI coding agent (Anomaly)

- **Repo**: github.com/anomalyco/opencode (TypeScript/Bun, MIT, 232k stars)
- **Install**: `curl -fsSL https://opencode.ai/v2/install | bash` (detects linux-arm64)
- **Runs**: Via `glibc-runner ~/.opencode/bin/opencode` — the binary is a Bun compiled executable, dynamically linked to glibc
- **Test**: `opencode --version` → v2.5.1, full help with subcommands (acp, api, upgrade, etc.)
- **Notes**: npm explicitly blocks `android` platform. The curl install script works because `uname -s` returns `Linux`. 256 MB binary. Has a Rust CLI component (`cli-rs`, requires Rust 1.99.1) but the main binary is Bun-compiled. Same Bun BuildID as Amp.

### Amp 0.0.1796875240 — AI coding agent (Sourcegraph)

- **Repo**: Not public (org: github.com/ampcode)
- **Install**: `curl -fsSL https://ampcode.com/install.sh | bash` (detects linux-arm64)
- **Runs**: Via `glibc-runner ~/.amp/bin/amp` — dynamically linked to glibc
- **Test**: `amp --version` works, full CLI with orbs, login, threads, services
- **Notes**: 150 MB binary. Closed-source. JS/TS on Bun. Needs Amp account to use. Supports self-hosted orbs and cloud execution. The installer puts binaries in `~/.amp/bin`.

## Recommendation Tiers

### Tier 1 — Native, no friction
- **fx**: Install and forget. Essential JSON tool.
- **Oh My Posh**: Statically linked, works out of the box.
- **Pi**: One `termux-fix-shebang` and it's fully native. Good AI coding agent for Termux.

### Tier 2 — Native with caveats
- **Hermes Agent**: Heaviest but most feature-complete. Dedicated Termux support (even if canary-only). Best for multi-platform bot/agent workflows.
- **OpenClaw**: Works but on unsupported Node version. Upgrade Node to 24.16+ for full compatibility.

### Tier 3 — Requires glibc-runner
- **OpenCode**: Full-featured coding agent but needs glibc wrapper for every invocation.
- **Amp**: Same glibc situation. Smaller binary. Closed-source, needs account.
