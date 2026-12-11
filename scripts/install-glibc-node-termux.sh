#!/data/data/com.termux/files/usr/bin/bash
#
# install-glibc-node-termux.sh
#
# Installs the official glibc linux-arm64 Node.js on Termux, together with the
# pieces that let it spawn child processes, and the OpenClaw launcher that uses it.
# Sources live next to this script in scripts/glibc-node/.
#
# Why
# ---
# Termux's bionic Node lags upstream (24.9 at the time of writing); OpenClaw needs
# >=24.16 for the node:sqlite NUL fix. The official glibc build runs under Termux's
# glibc loader ($PREFIX/glibc/lib/ld-linux-aarch64.so.1), but started as
# `ld.so node`, /proc/self/exe (so process.execPath) is the loader and
# child_process.fork() fails with "invalid ELF header". Installed pieces:
#
#   node-<version>         official binary, unmodified (patchelf'ing it segfaults)
#   node-current           symlink to the active version
#   glibc-node             bionic userland-exec wrapper (built from
#                          glibc-node-wrapper.c, adapted from bun-on-termux);
#                          /proc/self/exe is the wrapper, so forks re-enter it
#   fix-execpath.cjs       --require preload: process.execPath -> glibc-node, and
#                          restores LD_PRELOAD (termux-exec) for child processes
#   android-ancestors.cjs  --require preload for OpenClaw: restores its Android
#                          exemption from the writable-ancestor check
#   ~/.local/bin/openclaw  launcher (does NOT use glibc-runner, which runs
#                          `ld.so $@` unquoted and splits arguments)
#
# Re-running is safe: an existing node-<version> is kept, everything else is
# replaced atomically (rename, never in-place rewrite of a mapped binary).
#
# Usage: install-glibc-node-termux.sh [--node-version <x.y.z>] [--bin-dir <dir>]
#                                     [--lib-dir <dir>] [--no-launcher]
#
set -euo pipefail

PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
NODE_VERSION="24.22.3"
LIB_DIR="$HOME/.local/lib/glibc-node"
BIN_DIR="$HOME/.local/bin"
INSTALL_LAUNCHER=1
CURL_BIN="$PREFIX/bin/curl"   # bypass any exported shell wrapper
GLIBC_LD_SO="$PREFIX/glibc/lib/ld-linux-aarch64.so.1"
# Resolve symlinks: npm installs this script as a symlink in node_modules/.bin.
SRC_DIR="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/glibc-node"

die() { echo "[ERROR] $*" >&2; exit 1; }
log() { echo "[glibc-node] $*"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --node-version) [ -n "${2:-}" ] || die "missing value for $1"; NODE_VERSION="$2"; shift ;;
    --bin-dir)      [ -n "${2:-}" ] || die "missing value for $1"; BIN_DIR="$2"; shift ;;
    --lib-dir)      [ -n "${2:-}" ] || die "missing value for $1"; LIB_DIR="$2"; shift ;;
    --no-launcher)  INSTALL_LAUNCHER=0 ;;
    -h|--help)      sed -n '2,34p' "$0"; exit 0 ;;
    *) die "unknown parameter: $1" ;;
  esac
  shift
done

[[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad Node version: $NODE_VERSION"
[ "$(uname -m)" = "aarch64" ] || die "only aarch64 is supported (got $(uname -m))"
[ -x "$GLIBC_LD_SO" ] || die "glibc loader missing: $GLIBC_LD_SO (pkg install glibc-repo && pkg install glibc)"
for tool in clang tar xz sha256sum; do
  command -v "$tool" >/dev/null || die "$tool not found"
done
[ -x "$CURL_BIN" ] || die "curl not found at $CURL_BIN"
for f in glibc-node-wrapper.c fix-execpath.cjs android-ancestors.cjs openclaw; do
  [ -f "$SRC_DIR/$f" ] || die "missing source: $SRC_DIR/$f"
done

mkdir -p "$LIB_DIR"
# Scratch space inside LIB_DIR: same filesystem, so the final mv is an atomic rename.
# ($TMPDIR is swept on this device and may be another mount.)
WORK="$(mktemp -d "$LIB_DIR/.install.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# install_atomic <src> <dest> <mode>: copy to a temp beside dest, then rename over it,
# so running processes keep the old inode instead of faulting on rewritten pages.
install_atomic() {
  local src="$1" dest="$2" mode="$3" tmp
  tmp="$(mktemp "$(dirname "$dest")/.$(basename "$dest").XXXXXX")"
  cp "$src" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$dest"
}

# --- 1. Node binary -------------------------------------------------------------
NODE_BIN="$LIB_DIR/node-$NODE_VERSION"
if [ -x "$NODE_BIN" ]; then
  log "node-$NODE_VERSION already installed"
else
  tarball="node-v$NODE_VERSION-linux-arm64.tar.xz"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  log "downloading $tarball"
  "$CURL_BIN" -fsSL --retry 3 -o "$WORK/$tarball" "$base/$tarball"
  "$CURL_BIN" -fsSL --retry 3 -o "$WORK/SHASUMS256.txt" "$base/SHASUMS256.txt"
  expected="$(awk -v f="$tarball" '$2 == f { print $1 }' "$WORK/SHASUMS256.txt")"
  [ -n "$expected" ] || die "$tarball not listed in SHASUMS256.txt"
  actual="$(sha256sum "$WORK/$tarball" | awk '{ print $1 }')"
  [ "$expected" = "$actual" ] || die "SHA-256 mismatch for $tarball (expected $expected, got $actual)"
  log "SHA-256 verified"
  tar -xJf "$WORK/$tarball" -C "$WORK" "node-v$NODE_VERSION-linux-arm64/bin/node"
  install_atomic "$WORK/node-v$NODE_VERSION-linux-arm64/bin/node" "$NODE_BIN" 0755
fi
got="$(env -u LD_PRELOAD "$GLIBC_LD_SO" "$NODE_BIN" --version)"
[ "$got" = "v$NODE_VERSION" ] || die "node-$NODE_VERSION reports '$got'"

# --- 2. userland-exec wrapper ---------------------------------------------------
log "building glibc-node"
# No -Werror: a newer clang adding a warning must not block the install.
clang -O2 -Wall -DGLIBC_PREFIX="\"$PREFIX/glibc\"" \
  -o "$WORK/glibc-node" "$SRC_DIR/glibc-node-wrapper.c"
install_atomic "$WORK/glibc-node" "$LIB_DIR/glibc-node" 0755

# --- 3. preloads ----------------------------------------------------------------
install_atomic "$SRC_DIR/fix-execpath.cjs" "$LIB_DIR/fix-execpath.cjs" 0644
install_atomic "$SRC_DIR/android-ancestors.cjs" "$LIB_DIR/android-ancestors.cjs" 0644

# --- 4. node-current symlink (atomic swap) --------------------------------------
ln -s "node-$NODE_VERSION" "$WORK/node-current"
mv -fT "$WORK/node-current" "$LIB_DIR/node-current"
log "node-current -> node-$NODE_VERSION"

# --- 5. OpenClaw launcher -------------------------------------------------------
if [ "$INSTALL_LAUNCHER" = 1 ]; then
  mkdir -p "$BIN_DIR"
  # The launcher hardcodes ~/.local/lib/glibc-node; point it at a custom --lib-dir.
  if [ "$LIB_DIR" = "$HOME/.local/lib/glibc-node" ]; then
    cp "$SRC_DIR/openclaw" "$WORK/openclaw"
  else
    sed "s|^GLIBC_NODE_DIR=.*|GLIBC_NODE_DIR=\"$LIB_DIR\"|" "$SRC_DIR/openclaw" > "$WORK/openclaw"
  fi
  install_atomic "$WORK/openclaw" "$BIN_DIR/openclaw" 0755
  log "launcher: $BIN_DIR/openclaw"
  [ -f "$PREFIX/lib/node_modules/openclaw/openclaw.mjs" ] ||
    log "OpenClaw is not installed yet: npm install -g --ignore-scripts openclaw"
fi

# --- 6. smoke test: fork() through the wrapper with arguments intact ------------
log "testing fork() under glibc Node"
cat > "$WORK/child.js" <<'EOF'
process.send({ argv: process.argv.slice(2), version: process.version });
EOF
result="$(env -u LD_PRELOAD "$GLIBC_LD_SO" "$LIB_DIR/node-current" \
  --require "$LIB_DIR/fix-execpath.cjs" -e '
    const { fork } = require("node:child_process");
    require("node:sqlite");
    const child = fork(process.argv[1], ["a b", "*"]);
    child.on("message", (m) => { console.log(JSON.stringify(m)); child.disconnect(); });
  ' "$WORK/child.js")"
expected_result="{\"argv\":[\"a b\",\"*\"],\"version\":\"v$NODE_VERSION\"}"
[ "$result" = "$expected_result" ] || die "fork test failed: got '$result'"
log "ok: $result"
