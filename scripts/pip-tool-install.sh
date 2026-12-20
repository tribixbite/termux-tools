#!/data/data/com.termux/files/usr/bin/bash
# pip-tool-install.sh — install a Python CLI tool into an isolated venv on Termux.
#
# Why this exists instead of `uv tool install` / `pipx`:
#   uv cannot install source-built C-extension packages on Termux. uv has
#   Rust-side Android OS detection that forces it to expect `android_*` wheel
#   tags, but Termux's python3.12 reports `linux_aarch64` (sys.platform=="linux"),
#   so every source build is tagged linux and uv rejects it as "not compatible
#   with the current Python 3.12 on Android aarch64". Neither `--python-platform
#   linux` (pulls wrong-arch / glibc manylinux wheels that don't dlopen on
#   bionic) nor `_PYTHON_HOST_PLATFORM=android_*` (breaks uv's interpreter probe)
#   is a workable override. pip has no post-build tag recheck, so it installs the
#   freshly built wheel as-is — built against bionic, runs natively.
#
# Also prefers python3.12, whose `sys.platform == "linux"` makes sdists that
# hard-reject android (e.g. psutil 7.x: "platform android is not supported")
# build cleanly. python3.13+ reports "android" and those sdists abort. Current
# Termux no longer ships 3.12, so without it this uses python3 (3.13+). For
# those, the venv sees Termux's own Python packages (--system-site-packages),
# and when a C extension fails to build, the Termux build of it
# (python-<name>, e.g. python-psutil, patched for android) is installed with
# pkg and pip retried, up to 3 packages.
#
# Usage:
#   pip-tool-install.sh <pip-spec> [--bin name1,name2] [--with extra1,extra2]
# Examples:
#   pip-tool-install.sh maigret --with setuptools
#   pip-tool-install.sh 'some-tool==1.2' --bin some-tool --with setuptools,wheel
set -euo pipefail

usage="usage: pip-tool-install.sh <pip-spec> [--bin n1,n2] [--with e1,e2]"
case "${1:-}" in -h|--help) echo "$usage"; exit 0 ;; esac

if [ -n "${PIP_TOOL_PYTHON:-}" ]; then
  PY="$PIP_TOOL_PYTHON"
elif command -v python3.12 >/dev/null; then
  PY=python3.12
else
  PY=python3
fi
VENVROOT="${PIP_TOOL_VENVROOT:-$HOME/.local/share/pip-tools}"
BINDIR="${PIP_TOOL_BINDIR:-$HOME/.local/bin}"

spec="${1:?$usage}"
shift || true
bins=""; extras=""
while [ $# -gt 0 ]; do
  case "$1" in
    --bin)  bins="$2"; shift 2 ;;
    --with) extras="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

# Derive a venv name from the package portion of the spec (strip version/extras).
name="$(printf '%s' "$spec" | sed -E 's/[<>=!~ ].*$//; s/\[.*$//')"
venv="$VENVROOT/$name"

command -v "$PY" >/dev/null || { echo "interpreter '$PY' not found" >&2; exit 1; }
mkdir -p "$VENVROOT" "$BINDIR"
rm -rf "$venv"
# --system-site-packages: lets pip reuse Termux's prebuilt C extensions.
"$PY" -m venv --system-site-packages "$venv"
"$venv/bin/pip" install --quiet --upgrade pip setuptools wheel
if [ -n "$extras" ]; then
  "$venv/bin/pip" install --quiet ${extras//,/ }
fi
# termux_pkg_for <pip-name>: print the Termux package name if one exists.
termux_pkg_for() {
  local pkgname
  pkgname="python-$(printf '%s' "$1" | tr 'A-Z_.' 'a-z--')"
  if command -v apt-cache >/dev/null && apt-cache show "$pkgname" >/dev/null 2>&1; then
    echo "$pkgname"
  elif command -v pacman >/dev/null && pacman -Si "$pkgname" >/dev/null 2>&1; then
    echo "$pkgname"
  fi
}

piplog="$(mktemp)"
trap 'rm -f "$piplog"' EXIT
for attempt in 0 1 2 3; do
  if "$venv/bin/pip" install "$spec" 2>&1 | tee "$piplog"; then break; fi
  # pip 26: "Failed to build 'psutil' when ..."; older: "Failed building wheel for psutil".
  failed="$(sed -nE "s/.*Failed (to build|building wheel for) '?([A-Za-z0-9_.-]+)'?.*/\2/p" "$piplog" | head -1)"
  termux_pkg="$([ -n "$failed" ] && termux_pkg_for "$failed" || true)"
  if [ "$attempt" -lt 3 ] && [ -n "$termux_pkg" ] && command -v pkg >/dev/null; then
    echo "pip-tool-install: '$failed' did not build; installing Termux's $termux_pkg and retrying" >&2
    pkg install -y "$termux_pkg"
    continue
  fi
  echo "pip-tool-install: install failed${failed:+ ('$failed' did not build and Termux has no python-$failed package)}" >&2
  # Missing build tools are the other common cause on a fresh Termux.
  if grep -q "CMake .* is required\|cmake: not found\|No such file or directory: 'cmake'" "$piplog"; then
    echo "  the build needs CMake: pkg install cmake" >&2
  fi
  if grep -qi "can't find Rust compiler\|cargo: not found\|rustc: not found" "$piplog"; then
    echo "  the build needs Rust: pkg install rust" >&2
  fi
  exit 1
done

# Symlink entrypoints. Default: the derived package name; override with --bin.
if [ -z "$bins" ]; then bins="$name"; fi
for b in ${bins//,/ }; do
  if [ -x "$venv/bin/$b" ]; then
    ln -sf "$venv/bin/$b" "$BINDIR/$b"
    echo "linked $BINDIR/$b -> $venv/bin/$b"
  else
    echo "WARN: no entrypoint '$b' in $venv/bin" >&2
  fi
done
echo "done: $name installed at $venv"
