#!/data/data/com.termux/files/usr/bin/bash
#
# install-bun-termux.sh
#
# Installs bun-termux (https://github.com/tribixbite/bun-on-termux) and the
# launchers that run Bun-compiled glibc CLIs (OpenCode, Amp, omp) through it.
#
# Why
# ---
# Bun single-file executables are glibc binaries. Started through glibc-runner
# (`ld.so <binary>`), /proc/self/exe is the loader, so every child the tool
# spawns by re-executing itself fails, and glibc-runner splits arguments with
# spaces (it runs `ld.so $@` unquoted). bun-on-termux fixes both:
#
#   bun-termux   bionic C wrapper: userland-execs glibc's ld.so with the binary
#                named by BUN_BINARY_PATH (default ~/.bun/bin/buno), filtering
#                LD_PRELOAD so libtermux-exec.so never reaches glibc
#   bun-shim.so  glibc LD_PRELOAD shim: execve (children get the loader too,
#                shebangs are translated), /proc/stat, restricted-dir stat/open,
#                hardlink fallback
#
# Any Bun binary runs as:  env BUN_BINARY_PATH=<binary> ~/.bun/bin/bun-termux ...
# Set BUN_BINARY_PATH explicitly: a parent Bun process (Claude Code is one)
# exports its own binary there.
#
# What this installs
# ------------------
#   ~/.bun/bin/bun-termux, ~/.bun/lib/bun-shim.so   built from source with clang
#                                (only if missing, or with --rebuild)
#   ~/.bun/bin/buno              the Bun runtime, only with --bun-version
#                                (official bun-linux-aarch64.zip, SHA-256 verified)
#   ~/.local/bin/opencode        launcher, if ~/.opencode/bin/opencode exists
#   ~/.local/bin/amp             launcher, if ~/.amp/bin/amp exists (replaces the
#                                installer's symlink to the raw glibc binary)
#   ~/.local/bin/omp             launcher; omp's installer leaves the raw binary
#                                there, which is moved to ~/.omp/bin/omp first
#
# Every file is replaced by atomic rename. bun-termux and the shim are mapped by
# every running Bun process (including Claude Code sessions); overwriting them in
# place (cp, as bun-on-termux's `make install` does) crashes those processes.
#
# The bun/bunx bash wrappers and bunfig.toml are left to bun-on-termux's setup.sh.
#
# Usage: install-bun-termux.sh [--src <bun-on-termux checkout>] [--rebuild]
#                              [--bun-version <x.y.z>] [--bin-dir <dir>]
#                              [--no-launchers]
#
# BUN_INSTALL (default ~/.bun) selects where bun-termux, the shim and buno go.
#
set -euo pipefail

PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
REPO_URL="https://github.com/tribixbite/bun-on-termux.git"
SRC=""
REBUILD=0
BUN_VERSION=""
INSTALL_LAUNCHERS=1
BUN_DIR="${BUN_INSTALL:-$HOME/.bun}"
BIN_DIR="$HOME/.local/bin"
CURL_BIN="$PREFIX/bin/curl"   # bypass any exported shell wrapper

die() { echo "[ERROR] $*" >&2; exit 1; }
log() { echo "[bun-termux] $*"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --src)          [ -n "${2:-}" ] || die "missing value for $1"; SRC="$2"; shift ;;
    --rebuild)      REBUILD=1 ;;
    --bun-version)  [ -n "${2:-}" ] || die "missing value for $1"; BUN_VERSION="$2"; shift ;;
    --bin-dir)      [ -n "${2:-}" ] || die "missing value for $1"; BIN_DIR="$2"; shift ;;
    --no-launchers) INSTALL_LAUNCHERS=0 ;;
    -h|--help)      sed -n '2,48p' "$0"; exit 0 ;;
    *) die "unknown parameter: $1" ;;
  esac
  shift
done

[ "$(uname -m)" = "aarch64" ] || die "only aarch64 is supported (got $(uname -m))"
[ -x "$PREFIX/glibc/lib/ld-linux-aarch64.so.1" ] ||
  die "glibc runtime missing (apt: pkg install glibc-repo && pkg install glibc-runner; pacman: pacman -S glibc-runner)"
[ -z "$BUN_VERSION" ] || [[ "$BUN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "bad Bun version: $BUN_VERSION"

mkdir -p "$BUN_DIR/bin" "$BUN_DIR/lib" "$BUN_DIR/tmp/fake-root"
# Scratch space on the same filesystem as the targets, so mv is an atomic rename.
WORK="$(mktemp -d "$BUN_DIR/tmp/.install.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# install_atomic <src> <dest> <mode>: copy beside dest, then rename over it.
install_atomic() {
  local src="$1" dest="$2" mode="$3" tmp
  tmp="$(mktemp "$(dirname "$dest")/.$(basename "$dest").XXXXXX")"
  cp "$src" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$dest"
}

# --- 1. bun-termux + bun-shim.so ------------------------------------------------
WRAPPER="$BUN_DIR/bin/bun-termux"
SHIM="$BUN_DIR/lib/bun-shim.so"
if [ "$REBUILD" = 0 ] && [ -x "$WRAPPER" ] && [ -f "$SHIM" ]; then
  log "bun-termux already installed (--rebuild to rebuild from source)"
else
  command -v clang >/dev/null || die "clang not found (pkg install clang)"
  command -v make >/dev/null || die "make not found (pkg install make)"
  [ -d "$PREFIX/glibc/include" ] || die "glibc headers missing (reinstall glibc-runner; it depends on glibc)"
  if [ -z "$SRC" ]; then
    if [ -f "$HOME/git/bun-on-termux/src/bun-termux.c" ]; then
      SRC="$HOME/git/bun-on-termux"
    else
      command -v git >/dev/null || die "git not found"
      log "cloning $REPO_URL"
      git clone -q --depth 1 "$REPO_URL" "$WORK/bun-on-termux"
      SRC="$WORK/bun-on-termux"
    fi
  fi
  [ -f "$SRC/src/bun-termux.c" ] && [ -f "$SRC/src/shim.c" ] ||
    die "not a bun-on-termux checkout: $SRC"
  log "building from $SRC ($(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo unknown))"
  # Build into $WORK: the Makefile's artifact names are overridable, which keeps
  # the checkout clean and avoids its non-atomic `make install`.
  make -s -C "$SRC" SHIM_SO="$WORK/bun-shim.so" WRAPPER_BIN="$WORK/bun-termux" \
    "$WORK/bun-shim.so" "$WORK/bun-termux"
  install_atomic "$WORK/bun-shim.so" "$SHIM" 0755
  install_atomic "$WORK/bun-termux" "$WRAPPER" 0755
  log "installed $WRAPPER and $SHIM"
fi

# --- 2. Bun runtime (optional) --------------------------------------------------
BUNO="$BUN_DIR/bin/buno"
if [ -n "$BUN_VERSION" ]; then
  command -v unzip >/dev/null || die "unzip not found (pkg install unzip)"
  [ -x "$CURL_BIN" ] || die "curl not found at $CURL_BIN"
  zip="bun-linux-aarch64.zip"
  base="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
  log "downloading Bun $BUN_VERSION"
  "$CURL_BIN" -fsSL --retry 3 -o "$WORK/$zip" "$base/$zip"
  "$CURL_BIN" -fsSL --retry 3 -o "$WORK/SHASUMS256.txt" "$base/SHASUMS256.txt"
  expected="$(awk -v f="$zip" '$2 == f { print $1 }' "$WORK/SHASUMS256.txt")"
  [ -n "$expected" ] || die "$zip not listed in SHASUMS256.txt"
  actual="$(sha256sum "$WORK/$zip" | awk '{ print $1 }')"
  [ "$expected" = "$actual" ] || die "SHA-256 mismatch for $zip (expected $expected, got $actual)"
  log "SHA-256 verified"
  unzip -q -o "$WORK/$zip" -d "$WORK"
  install_atomic "$WORK/bun-linux-aarch64/bun" "$BUNO" 0755
fi
if [ -x "$BUNO" ]; then
  got="$(env BUN_BINARY_PATH="$BUNO" "$WRAPPER" --version)"
  [ -z "$BUN_VERSION" ] || [ "$got" = "$BUN_VERSION" ] || die "buno reports '$got'"
  log "buno: Bun $got"
else
  log "no Bun runtime at $BUNO (install one with --bun-version <x.y.z>)"
fi

# --- 3. launchers for Bun-compiled CLIs -----------------------------------------
# write_launcher <name> <binary>: writes $BIN_DIR/<name> running <binary> via bun-termux.
write_launcher() {
  local name="$1" binary="$2"
  cat > "$WORK/$name" <<EOF
#!$PREFIX/bin/bash
# $name on Termux: a Bun-compiled glibc binary, run through bun-termux so its
# child processes also get the glibc loader. BUN_BINARY_PATH is set explicitly
# because a parent Bun process (e.g. Claude Code) exports its own binary there.
# Generated by termux-tools scripts/install-bun-termux.sh.
exec env BUN_INSTALL="$BUN_DIR" BUN_BINARY_PATH="$binary" "$WRAPPER" "\$@"
EOF
  install_atomic "$WORK/$name" "$BIN_DIR/$name" 0755
  # Smoke test: the CLI must start and print a version through the launcher.
  # Capture everything, then keep line 1: piping into `head -1` under pipefail could
  # SIGPIPE a CLI that prints more and fail a working install.
  local output
  output="$("$BIN_DIR/$name" --version 2>&1)" || die "$name --version failed: $output"
  local version="${output%%$'\n'*}"
  log "launcher: $BIN_DIR/$name ($version)"
}

if [ "$INSTALL_LAUNCHERS" = 1 ]; then
  mkdir -p "$BIN_DIR"
  found=0
  # omp's installer puts its glibc binary at $BIN_DIR/omp itself, and its own
  # start check fails there ("not found": no glibc loader). Move the raw ELF
  # aside so the launcher can take the name. Re-run after an omp self-update.
  OMP_BINARY="$HOME/.omp/bin/omp"
  if [ -f "$BIN_DIR/omp" ] && [ "$(head -c 4 "$BIN_DIR/omp" | od -An -c | tr -d ' \n')" = '177ELF' ]; then
    mkdir -p "$(dirname "$OMP_BINARY")"
    mv -f "$BIN_DIR/omp" "$OMP_BINARY"
    log "moved the omp binary to $OMP_BINARY"
  fi
  for entry in "opencode:$HOME/.opencode/bin/opencode" "amp:$HOME/.amp/bin/amp" "omp:$OMP_BINARY"; do
    name="${entry%%:*}" binary="${entry#*:}"
    [ -x "$binary" ] || continue
    write_launcher "$name" "$binary"
    found=1
  done
  [ "$found" = 1 ] || log "no OpenCode, Amp or omp install found; no launchers written"
fi
