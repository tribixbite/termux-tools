---
name: termux-package-management
description: Use when installing, upgrading or diagnosing packages on this Termux (pacman is the source of truth, apt/dpkg is a stale shadow), or when pkg, apt and pacman disagree.
---

# Package Management on Termux (pacman-based)

## Important: This is pacman-based Termux
This Termux installation uses **pacman v7.0.0**, NOT apt/dpkg.
Do NOT use `apt install`, `dpkg`, or `apt-get` commands.

## System Packages

### Install
```bash
pkg install <name>                         # Preferred wrapper around pacman
pacman -S <name>                           # Direct pacman install
```

### Force install (common need)
Many installs on Termux hit filesystem conflicts. Use `--overwrite`:
```bash
pkg install <name> --overwrite='*'         # Force via pkg wrapper
pacman -S --overwrite='*' <name>           # Force via pacman directly
```

### Search
```bash
pkg search <term>                          # Search package names + descriptions
pacman -Ss <term>                          # Direct pacman search
```

### Update all packages
```bash
pkg upgrade                                # Update everything
pacman -Syu                                # Direct pacman update
```

### Package info
```bash
pkg show <name>                            # Package details
pacman -Qi <name>                          # Query installed package info
pacman -Ql <name>                          # List files in installed package
```

### Remove
```bash
pkg uninstall <name>                       # Remove package
pacman -R <name>                           # Direct pacman remove
pacman -Rns <name>                         # Remove with deps and config
```

## Repositories (7 total)
- **main** — core Termux packages (bionic/Android libc)
- **x11** — X11/GUI packages (Termux:X11, bionic)
- **root** — root-required packages
- **tur** — Termux User Repository (community, bionic)
- **tur-continuous** — TUR rolling builds
- **tur-multilib** — TUR multilib packages
- **gpkg** — glibc packages (separate rootfs at `$PREFIX/glibc`)

## Bionic vs. glibc — decide BEFORE starting a C/C++ build

Two parallel Termux runtimes live on this device:

- **Bionic** (Android libc, default) — everything in `main`/`x11`/`tur`. Runs via the normal Termux shell.
- **glibc** (`gpkg` repo, rootfs at `$PREFIX/glibc`) — runs via `grun` (glibc-runner) or the `bun-on-termux` C wrapper. Use only when you must execute a pre-built glibc binary.

### What the `x11` repo (bionic) already ships for GUI builds

Available today, no qemu, no sysroot, no glibc: `gtk3`, `wxwidgets` (3.3.x), `webkit2gtk-4.1`, `glew`, `glfw`, `mesa` + dev, `libepoxy`, `libcairo`, `pango`, `harfbuzz`, `fontconfig`, `freetype`, full X11, `gstreamer` family, `libsecret`, `libdbus`. This is exactly what `sabamdarif/termux-desktop` installs and what OrcaSlicer/BambuStudio forks build against under that setup.

### What `gpkg` (glibc) is MISSING (verified April 2026)

**No** `wxwidgets-glibc`, `gtk3-glibc`, `webkit2gtk-glibc`, `glew-glibc`, `glfw-glibc`, `gstreamer-glibc`, `gdk-pixbuf-glibc`. GUI-toolkit-based builds cannot link under pure glibc without compiling the toolkits from source (hours).

### Rule of thumb

1. **Building a GUI-ish C++ app from source** (PrusaSlicer / OrcaSlicer / BambuStudio / Blender / wx-based / GTK-based) → build as **bionic** with the `x11` repo.
2. **Running a pre-built glibc-only binary** (bun, rustup-fetched tools, proprietary Linux binaries) → **glibc** via `grun`. See `bun-on-termux` notes for wrapper/shim patterns.
3. **Running a pre-built x86_64-only binary** → see `running-x86-binaries-on-termux.md` for qemu + amd64-sysroot.

**Do NOT mix** — a bionic shared lib cannot be loaded into a glibc process (different `struct FILE`, different TLS layout). Pick one target per build.

## Python Packages

### Preferred: uv (fast, isolated)
```bash
uv tool install <name>                     # CLI tools in isolated envs (preferred)
uv pip install <name>                      # Install into system Python
uv pip install --user <name>               # User-level install
```

### Fallback: pip
```bash
pip install <name>                         # Use uv instead when possible
pip install --break-system-packages <name> # Force if externally-managed error
```

## Node.js / Bun Packages

### Global tools
```bash
bun add -g <pkg>                           # Bun global install (preferred)
npm install -g <pkg>                       # npm global install
```

### Rust tools
```bash
cargo install <name>                       # Build from source
cargo binstall <name>                      # Pre-built binary (faster)
```

## Common Issues

### Filesystem conflicts during install
```
error: failed to commit transaction (conflicting files)
<package>: /path/to/file exists in filesystem
```
Fix: `pkg install <name> --overwrite='*'`

### PGP key errors
```bash
pacman-key --init
pacman-key --populate
```

### Broken packages after update
```bash
pkg install <name> --overwrite='*'         # Usually fixes it
```
