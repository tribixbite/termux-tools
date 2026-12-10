# CLI Tools Audit for Termux (2026-12-10)

Device: Samsung S25 Ultra (SM-S938U1), Android 15, aarch64
Termux: Node 24.9.0, Go 1.26.3, Python 3.13.13, Rust 1.95.0

## Results Summary

| Tool | Type | Runs on Termux | Method | Disk | Verdict |
|------|------|----------------|--------|------|---------|
| **fx** | Zig coding agent (Vercel) | Native | curl installer, static binary | 7.7 MB | Best fit |
| **Pi** | AI coding agent | Native | `npm install -g` + `termux-fix-shebang` | 171 MB | Works well |
| **Hermes Agent** | AI agent (Nous Research) | Native | Dedicated Termux APT repo (canary) | 886 MB | Works, heavy |
| **OpenClaw** | AI assistant (OpenClaw Foundation) | Native | `npm install -g --ignore-scripts` | 648 MB | Works with caveats |
| **omp** | Coding agent + IDE (Oh My Pi) | glibc-runner | curl installer | 306 MB | Works, needs wrapper |
| **OpenCode** | AI coding agent (Anomaly) | glibc-runner | curl install script | 256 MB | Works, needs wrapper |
| **Amp** | AI coding agent (Sourcegraph) | glibc-runner | curl install script | 150 MB | Works, needs wrapper |

## Detailed Findings

### fx 0.0.20 — tiny native coding agent (Vercel Labs)

- **Repo**: github.com/vercel-labs/fx (Zig, Apache-2.0)
- **Install**: `curl -fsSL https://fx.sh/setup.sh | bash` → installs to `~/.local/bin/fx`
- **Runs**: Natively — the binary is **statically linked** Zig, 7.7 MB
- **Test**: `fx --version` → 0.0.20, full CLI with sessions, PR drafting, GitHub issues, MCP, skills, subagents, ACP
- **Notes**: Smallest binary by far. Statically linked = zero friction on Termux. Experimental status. Supports Vercel AI Gateway, OpenAI, Gemini, Grok, Ollama, OpenRouter. The JS SDK (`libfx`) is published separately. Can build from source with Zig 0.17.1.
- **Login**: `fx login` (Vercel, Google, Codex, Grok providers)

### Pi 1.9.0 — minimal extensible coding agent

- **Repo**: github.com/badlogic/pi-mono (TypeScript/Node, monorepo)
- **Install**: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` then `termux-fix-shebang $(which pi)`
- **Requires**: Node 22.19+ (we have 24.9.0)
- **Runs**: Natively via Node
- **Test**: `pi --version` → 1.9.0, `pi --help` shows full CLI with extensions, MCP, skills, themes, RPC
- **Notes**: Explicitly mentions Termux in its docs. Extensible with packages. Lightweight (171 MB). The shebang `#!/usr/bin/env node` doesn't work on Termux without the fix. Supports print/JSON/RPC modes for scripting. omp (Oh My Pi) is a fork of this.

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

### omp 19.4.11 — coding agent with IDE wired in (Oh My Pi)

- **Repo**: github.com/can1357/oh-my-pi (~80k lines Rust core + TypeScript, MIT)
- **Install**: `curl -fsSL https://omp.sh/install | sh` → installs to `~/.local/bin/omp`
- **Also**: `bun install -g @oh-my-pi/pi-coding-agent` (needs bun ≥1.4.4), `brew install can1357/tap/omp`
- **Runs**: Via `glibc-runner ~/.local/bin/omp` — dynamically linked to glibc
- **Test**: `omp --version` → 19.4.11, full CLI with model routing (--model, --smol, --slow, --plan), prewalk, goal mode, LSP/DAP integration
- **Notes**: 306 MB binary. Fork of Pi with 32+ built-in tools, 14 LSP operations, 28 DAP operations, 40+ model providers. Features: debugger support, language-server rename/references/diagnostics exposed to the model, delta-patch self-updates. Prebuilt binaries are SHA-256 verified via signed manifest.

### OpenCode 2.5.1 — open source AI coding agent (Anomaly)

- **Repo**: github.com/anomalyco/opencode (TypeScript/Bun, MIT, 232k stars)
- **Install**: `curl -fsSL https://opencode.ai/v2/install | bash` (detects linux-arm64)
- **Runs**: Via `glibc-runner ~/.opencode/bin/opencode` — the binary is a Bun compiled executable, dynamically linked to glibc
- **Test**: `opencode --version` → v2.5.1, full help with subcommands (acp, api, upgrade, etc.)
- **Notes**: npm explicitly blocks `android` platform. The curl install script works because `uname -s` returns `Linux`. 256 MB binary. Has a Rust CLI component (`cli-rs`, requires Rust 1.99.1) but the main binary is Bun-compiled.

### Amp 0.0.1796875240 — AI coding agent (Sourcegraph)

- **Repo**: Not public (org: github.com/ampcode)
- **Install**: `curl -fsSL https://ampcode.com/install.sh | bash` (detects linux-arm64)
- **Runs**: Via `glibc-runner ~/.amp/bin/amp` — dynamically linked to glibc
- **Test**: `amp --version` works, full CLI with orbs, login, threads, services
- **Notes**: 150 MB binary. Closed-source. JS/TS on Bun. Needs Amp account to use. Supports self-hosted orbs and cloud execution. The installer puts binaries in `~/.amp/bin`.

## Recommendation Tiers

### Tier 1 — Native, no friction
- **fx**: 7.7 MB statically-linked Zig binary. Fastest startup, smallest footprint. Experimental but fully functional. Best native coding agent for Termux.
- **Pi**: One `termux-fix-shebang` and it's fully native. 171 MB. Good extension/skills ecosystem. Explicit Termux docs.

### Tier 2 — Native with caveats
- **Hermes Agent**: Heaviest (886 MB) but most feature-complete. Dedicated Termux APT repo. Best for multi-platform bot/agent workflows (Telegram/Discord/Slack gateway).
- **OpenClaw**: Works but on unsupported Node version (need 24.16+, have 24.9). 648 MB. Best for multi-channel assistant workflows if Node is upgraded.

### Tier 3 — Requires glibc-runner
All three are glibc-linked and need `glibc-runner` for every invocation. Functional but adds a layer.
- **omp**: Most feature-rich coding agent (LSP/DAP/debugger). 306 MB. Fork of Pi with IDE integration.
- **OpenCode**: 256 MB. Largest community (232k stars). Free models included.
- **Amp**: 150 MB. Closed-source, needs account. Orb-based cloud execution.
