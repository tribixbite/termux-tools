---
name: bun-web-dev
description: "Use when creating or working on a Bun + TypeScript web project on Termux ARM64: project setup, dev servers, bundling, testing and Termux-specific Bun gotchas."
---

# Bun + TypeScript Web Development on Termux

## Overview
Bun is the preferred runtime and package manager for TypeScript/JavaScript web development on this Termux ARM64 environment. Use Bun over Node.js where possible for speed and DX.

Bun runs via a three-layer system:
1. **Bash wrapper** (`~/.bun/bin/bun`) — argument routing, package.json parsing, --cwd/--backend injection
2. **C wrapper** (`~/.bun/bin/bun-termux`) — userland exec: loads glibc's ld.so, constructs stack with env vars
3. **LD_PRELOAD shim** (`~/.bun/lib/bun-shim.so`) — intercepts glibc-internal syscalls (openat, stat, access, execve, link/linkat)

The real binary is `~/.bun/bin/buno` (official bun-linux-aarch64 release).

## Project Setup

### New project
```bash
bun init                          # Interactive init with TypeScript
bun init -y                       # Non-interactive blank project
bun init --react                  # React project with deps
bunx create-vite my-app --template vanilla   # Vite scaffold
bunx create-astro my-app -- --template basics # Astro scaffold
```

### Install dependencies
```bash
bun install                       # Install from bun.lockb / package.json
bun add <pkg>                     # Add dependency
bun add -d <pkg>                  # Add dev dependency
bun add -g <pkg>                  # Add global tool
```

### Termux specifics — handled automatically
The bash wrapper and shim handle these transparently:
- **CWD injection**: Wrapper auto-injects `--cwd` for install/add/remove/update
- **Copyfile backend**: Wrapper auto-injects `--backend=copyfile` for package management
- **Hardlink fallback**: Shim intercepts `link`/`linkat` and falls back to file copy when hardlinks fail (Android f2fs limitation)
- **Config skipping**: Wrapper skips `--config=` for `bun init`/`bun create` (avoids bun arg parsing bug)

No manual flags needed. Just run `bun install`, `bun add`, etc. as normal.

### Android native binary mismatch
Bun (via glibc-runner) detects platform as `linux arm64` and installs `linux-arm64-gnu` native `.node` modules. But Node.js on Termux (bionic) reports `process.platform === "android"` and can't dlopen glibc binaries.

**Affected packages** (any with platform-specific `.node` native modules):
- `rollup` → needs `@rollup/rollup-android-arm64` (Vite's bundler)
- `esbuild` → needs `@esbuild/android-arm64` (standalone binary)
- `lightningcss` → needs `lightningcss-android-arm64`
- `@tailwindcss/oxide` → needs `@tailwindcss/oxide-android-arm64`

**Symptoms**: `Cannot find module '@rollup/rollup-android-arm64'` or `dlopen failed: cannot locate symbol "bcmp"`.

**Fix pattern** — add a postinstall script that npm-installs android variants:
```bash
npm install @rollup/rollup-android-arm64@$(node -p "require('./node_modules/rollup/package.json').version") --no-save
```

See `craftmatic/scripts/fix-android-binaries.mjs` for a production example.

**Important**: Do NOT try symlinking `rollup-linux-arm64-musl` → `rollup-android-arm64`. The musl binary requires glibc symbols (`bcmp`) that Termux's bionic libc doesn't provide. You must install the actual android-arm64 package.

## Development

### Dev server
```bash
bun run dev                       # Runs vite dev or custom script
bun --watch src/index.ts          # File watcher for scripts
bun --hot src/server.ts           # Hot-reload for Hono/Express servers
```

### Build
```bash
bun run build                     # Vite production build
bun build src/index.ts --outdir=dist --target=bun   # Bun bundler
bun build src/index.ts --outdir=dist --target=browser --minify  # Browser bundle
```

### Compiled binaries
```bash
bun build --compile --outfile myapp src/index.ts  # Produces ~14KB binary
./myapp                           # Runs via wrapper -> buno
```

Compiled binaries are ~14KB because `/proc/self/exe` points to the C wrapper, not the 100MB buno. They require buno + bun-shim.so + glibc-runner on the target device. Use `helper_scripts/replace-runtime.py` to swap the runtime in binaries compiled elsewhere.

### Test
```bash
bun test                          # Built-in test runner (Jest-compatible)
bun test --watch                  # Watch mode
bun test --coverage               # Coverage report
```

## TypeScript Config
Recommended `tsconfig.json` for Bun:
```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["bun-types"],
    "outDir": "dist",
    "declaration": true
  },
  "include": ["src"]
}
```

## Common Issues

### LD_PRELOAD scope — raw syscalls bypass shim
Bun uses raw syscalls (io_uring, `SYS_openat`, `SYS_statx`) for JS-level file I/O, bypassing the LD_PRELOAD shim. This means:
- **Intercepted** (glibc-internal): directory traversal, /proc reads, shebang translation, hardlink fallback
- **Not intercepted** (bun raw syscalls): `fs.readFileSync()`, `fs.statSync()`, `fs.accessSync()`

FHS path translation (e.g., `/etc/hosts` → `$PREFIX/etc/hosts`) does not work for JS-level file APIs. Use `$PREFIX`-relative paths in code.

### spawnSync can't find commands via PATH
Bun's `spawnSync("tmux", [...])` fails silently instead of locating the binary via PATH.

**Fix**: Always resolve full paths before calling spawnSync:
```typescript
import { existsSync } from "fs";
import { join } from "path";

function resolveTermuxBin(name: string): string {
  const prefix = process.env.PREFIX ?? "/data/data/com.termux/files/usr";
  const candidate = join(prefix, "bin", name);
  if (existsSync(candidate)) return candidate;
  return name;
}

spawnSync(resolveTermuxBin("tmux"), ["list-sessions"], { encoding: "utf-8" });
```

### LD_PRELOAD stripped — am/app_process silently fails
The C wrapper filters `LD_PRELOAD` from the environment. Termux's `libtermux-exec-ld-preload.so` is required for `app_process` (the JVM wrapper used by `$PREFIX/bin/am`). Without it, `am` commands return exit 0 but do nothing.

**Fix**: Explicitly set `LD_PRELOAD` in the env passed to spawnSync:
```typescript
function amEnv(): NodeJS.ProcessEnv {
  const prefix = process.env.PREFIX ?? "/data/data/com.termux/files/usr";
  const ldPreload = join(prefix, "lib", "libtermux-exec-ld-preload.so");
  return { ...process.env, LD_PRELOAD: ldPreload };
}

spawnSync(AM_BIN, svcArgs, { timeout: 5000, stdio: "ignore", env: amEnv() });
```

### process.platform reports "linux" not "android"
Bun reports `process.platform === "linux"` on Termux, while Node.js reports `"android"`. This affects packages with platform gates:
- **Playwright**: Runs under bun (sees "linux") but rejects node (sees "android")
- **esbuild**: Installs `linux-arm64-gnu` binary under bun, but node needs `android-arm64`

**Implication**: Use `bun` to run platform-gated tools. Globally-installed tools (via `bun add -g`) get `#!/usr/bin/env node` shebangs, so Termux node runs them and they see "android".

**Fix — use `fix-node-shebang.sh`** (in bun-on-termux repo):
```bash
# List all fixable commands
helper_scripts/fix-node-shebang.sh --list

# Wrap a command to use bun instead of node
helper_scripts/fix-node-shebang.sh mcp-server-playwright

# Restore original symlink
helper_scripts/fix-node-shebang.sh --restore mcp-server-playwright
```
This replaces the bin symlink with a bash wrapper that does `exec bun <target.js> "$@"`. Re-installing the global package overwrites the wrapper, so re-run after `bun add -g`.

**For project-local tools** (like astro): create a `scripts/astro-cli.ts` wrapper that imports the CLI entry and calls it under bun. See `site/scripts/astro-cli.ts` for an example.

### bunfig.toml notes
- `backend = "copyfile"` is NOT a valid bunfig.toml key — it's CLI-only (`--backend=copyfile`)
- `--config=` flag breaks `bun init` (misinterprets "init" as folder name)
- Both are handled by the wrapper automatically

### esbuild build scripts
`bun build.cjs` fails because bun detects platform as `linux-arm64` but the installed esbuild binary is `android-arm64`. Use `bun run build` instead — the wrapper routes `node build.cjs` (or any non-bun script) as a shell command through node in the original CWD. This works because node correctly identifies the android platform.

**Key rule**: Never call `bun <file>.cjs` directly for esbuild scripts. Always use `bun run <script-name>` with the script defined in package.json as `"node build.cjs"`.

### bun.lockb conflicts
```bash
rm bun.lockb && bun install       # Regenerate lockfile (wrapper handles flags)
```

### If bun stops working
```bash
bun --version                     # Check wrapper works
which bun                         # Should point to ~/.bun/bin/bun
~/.bun/bin/buno --version         # Check real binary directly
ls ~/.bun/lib/bun-shim.so        # Verify shim exists
```

Rebuild from source if needed:
```bash
cd ~/git/bun-on-termux && make all && make install
```

### CI/CD builds (GitHub Actions, etc.)
On standard Linux CI runners, none of the Termux workarounds apply. Use normal `npm ci` or `bun install`. The `fix-android-binaries.mjs` script detects `process.platform !== "android"` and exits cleanly.
