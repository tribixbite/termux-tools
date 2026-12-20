#!/usr/bin/env bash
# setup-cfc-device.sh — install the slimmed Edge Canary build with the CFC
# (Claude-in-Chrome) extension and Chromium command-line flags on one device
# over adb.
#
# Runs from two layouts:
#   repo    edge-fix/setup-cfc-device.sh: APKs from output/signed (build.sh),
#           extension from ../edge-claude-ext (manifest "key" derived from
#           ../edge-claude-ext.pem), flags from config/command-line-flags.list.
#   bundle  install.sh inside a zip written by --bundle: uses the apks/,
#           cfc-ext/ and chrome-command-line beside it. Needs only adb and a
#           shell, so it works on a machine (or a Termux) without internet.
#
# Usage:
#   bash setup-cfc-device.sh [--wipe] [--no-launch] [serial]
#                                                install on one device;
#                              --no-launch: don't bring Edge to the front (the
#                              phone is in use); skips the extension check
#   bash setup-cfc-device.sh --bundle OUT.zip    (repo only) write offline zip
#   ADB="adb -P 5038" bash setup-cfc-device.sh 192.168.0.83:5555
#   EDGE_APKS_DIR=<dir> ...   stage the split APKs from <dir> instead of
#                             output/signed (e.g. Microsoft's original splits:
#                             passkeys work, privacy patches absent)
#
# Install steps:
#   1. USB debugging on (global adb_enabled=1). A non-debuggable build reads
#      /data/local/tmp/chrome-command-line only while adb_enabled=1 AND
#      debug_app=<package> (Chromium CommandLineInitUtil); if USB debugging is
#      later switched off, Edge silently starts without flags or extension.
#   2. Install the SPLIT bundle in place (-r keeps data when the installed Edge
#      has this build's signature). Never the APKEditor-merged APK: the merge
#      breaks the dark theme. An Edge with another signature (Play Store) can't
#      be updated in place: the script stops unless --wipe, which uninstalls it
#      first and DELETES that Edge's data.
#   3. Push the extension (manifest carries the "key", so its id stays
#      defkpflanhkgnhdhdehfbmkhphboncdg) and the flags file.
#   4. Set debug_app, restart Edge, and check over CDP that the extension
#      loaded (needs curl; otherwise prints how to check by hand).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PKG="com.microsoft.emmx.canary"
EXT_ID="defkpflanhkgnhdhdehfbmkhphboncdg"
SPLITS=(base.apk split_chrome.apk split_config.en.apk split_on_demand.apk)
# Extension files Edge needs (docs and store listing stay out); same list as
# scripts/push-extension.sh.
EXT_FILES=(background.js content.js popup.html popup.js launcher.html launcher.js icon16.png icon48.png icon128.png)
DEVICE_EXT="/data/local/tmp/cfc-ext"
DEVICE_FLAGS="/data/local/tmp/chrome-command-line"

read -r -a ADBCMD <<< "${ADB:-adb}"

WIPE=0
NO_LAUNCH=0
BUNDLE_OUT=""
SERIAL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --wipe) WIPE=1; shift ;;
    --no-launch) NO_LAUNCH=1; shift ;;
    --bundle) BUNDLE_OUT="${2:?--bundle needs an output .zip path}"; shift 2 ;;
    -h|--help) sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 1 ;;
    *) SERIAL="$1"; shift ;;
  esac
done

die() { echo "ERROR: $*" >&2; exit 1; }

# ─── Staging: bundle layout as-is, or build one from the repo ───

# stage_from_repo <dir> — copy APKs, keyed extension, flags file and this
# script (as install.sh) into <dir>, i.e. produce the bundle layout.
stage_from_repo() {
  local dir="$1" signed="${EDGE_APKS_DIR:-$SCRIPT_DIR/output/signed}" ext="$SCRIPT_DIR/../edge-claude-ext"
  local pem="$SCRIPT_DIR/../edge-claude-ext.pem" list="$SCRIPT_DIR/config/command-line-flags.list"
  local f key
  mkdir -p "$dir/apks" "$dir/cfc-ext"
  for f in "${SPLITS[@]}"; do
    [ -f "$signed/$f" ] || die "missing $signed/$f — run build.sh first"
    cp "$signed/$f" "$dir/apks/$f"
  done
  for f in "${EXT_FILES[@]}"; do
    [ -f "$ext/$f" ] && cp "$ext/$f" "$dir/cfc-ext/$f"
  done
  [ -f "$pem" ] || die "missing $pem (needed for the extension manifest key)"
  key=$(openssl rsa -in "$pem" -pubout -outform DER 2>/dev/null | base64 -w0)
  [ -n "$key" ] || die "could not derive the manifest key from $pem"
  node -e 'const m = require(process.argv[1]); m.key = process.argv[2]; process.stdout.write(JSON.stringify(m, null, 2) + "\n")' \
    "$(cd "$ext" && pwd)/manifest.json" "$key" > "$dir/cfc-ext/manifest.json"
  # One line, "_" as argv[0]. Kept quoting matters: host-resolver-rules has
  # spaces (scripts/push-flags.sh strips spaces and would corrupt it).
  python3 - "$list" > "$dir/chrome-command-line" <<'PY'
import sys
out = ["_"]
for raw in open(sys.argv[1]):
    line = raw.split("#", 1)[0].strip()
    if line:
        out.append(line)
sys.stdout.write(" ".join(out))
PY
  # Bridge for the extension (bundle users run it with node). Same dist/ layout
  # as the npm package: cli.js reads its version from ../package.json.
  mkdir -p "$dir/bridge/dist"
  cp "$SCRIPT_DIR/../bridge/dist/cli.js" "$dir/bridge/dist/"
  cp "$SCRIPT_DIR/../bridge/package.json" "$dir/bridge/"
  cp "$0" "$dir/install.sh"
  chmod 755 "$dir/install.sh"
}

if [ -d "$SCRIPT_DIR/apks" ]; then
  STAGE="$SCRIPT_DIR"
else
  STAGE="$(mktemp -d "${TMPDIR:-${PREFIX:-}/tmp}/cfc-stage.XXXXXX")"
  trap 'rm -rf "$STAGE"' EXIT
  stage_from_repo "$STAGE"
fi

if [ -n "$BUNDLE_OUT" ]; then
  [ "$STAGE" != "$SCRIPT_DIR" ] || die "--bundle runs from the repo, not from a bundle"
  [ -f "$SCRIPT_DIR/BUNDLE-README.txt" ] && cp "$SCRIPT_DIR/BUNDLE-README.txt" "$STAGE/README.txt"
  # EDGE_APKS_DIR means the caller picked other APKs (Microsoft's originals).
  if [ -n "${EDGE_APKS_DIR:-}" ]; then variant="stock (APKs from $EDGE_APKS_DIR)"; else variant="patched (output/signed)"; fi
  printf 'Variant: %s\nEdge: %s\nBuilt: %s\n' "$variant" \
    "$(aapt2 dump badging "$STAGE/apks/base.apk" 2>/dev/null | sed -n "s/.*versionName='\([^']*\)'.*/\1/p" | head -1)" \
    "$(date -u +%Y-%m-%dT%H:%MZ)" > "$STAGE/VARIANT.txt"
  # Signed CRX of the same extension (same id) for phones that never read the
  # flags file (GrapheneOS): Edge > Settings > Developer options > "Extension
  # install by crx". build-crx.js signs with ../edge-claude-ext.pem.
  node "$SCRIPT_DIR/../scripts/build-crx.js" >/dev/null || die "CRX build failed"
  cp "$SCRIPT_DIR/../dist/claude-code-bridge-latest.crx" "$STAGE/cfc-ext.crx"
  case "$BUNDLE_OUT" in /*) ;; *) BUNDLE_OUT="$PWD/$BUNDLE_OUT" ;; esac
  rm -f "$BUNDLE_OUT"
  # APKs are already compressed; -0 keeps zip fast and the bundle the same size.
  (cd "$STAGE" && zip -0 -r -q "$BUNDLE_OUT" .)
  echo "Wrote $BUNDLE_OUT ($(du -h "$BUNDLE_OUT" | cut -f1))"
  exit 0
fi

# ─── Install on one device ───

if [ -z "$SERIAL" ]; then
  DEVS=$("${ADBCMD[@]}" devices | awk 'NR > 1 && $2 == "device" {print $1}')
  N=$(echo "$DEVS" | awk 'NF' | wc -l | tr -d ' ')
  [ "$N" -eq 1 ] || die "$N adb devices online; pass a serial: $(echo $DEVS)"
  SERIAL="$DEVS"
fi
A=("${ADBCMD[@]}" -s "$SERIAL")
sh_() { "${A[@]}" shell "$@" | tr -d '\r'; }

MODEL=$(sh_ getprop ro.product.model)
SDK=$(sh_ getprop ro.build.version.sdk)
ABI=$(sh_ getprop ro.product.cpu.abi)
echo "== Target: $SERIAL ($MODEL, API $SDK, $ABI) =="
[ "$ABI" = "arm64-v8a" ] || die "this build is arm64-v8a only"
MIN_SDK=30
[ "$SDK" -ge "$MIN_SDK" ] || die "Edge Canary needs API $MIN_SDK+"

# 1. USB debugging: needed for the flags file on a non-debuggable build.
if [ "$(sh_ settings get global adb_enabled)" != "1" ]; then
  echo "-- turning USB debugging on (adb_enabled=1) --"
  sh_ settings put global adb_enabled 1
fi

# 2. Install the split bundle.
APKS=()
for f in "${SPLITS[@]}"; do APKS+=("$STAGE/apks/$f"); done
echo "-- installing split bundle --"
set +e
OUT=$("${A[@]}" install-multiple -r "${APKS[@]}" 2>&1)
RC=$?
set -e
echo "$OUT" | tail -2
if [ $RC -ne 0 ]; then
  case "$OUT" in
    *UPDATE_INCOMPATIBLE*|*"signatures do not match"*)
      if [ $WIPE -eq 1 ]; then
        echo "-- --wipe: uninstalling the differently signed Edge (its data is deleted) --"
        "${A[@]}" uninstall "$PKG"
        "${A[@]}" install-multiple "${APKS[@]}"
      else
        die "the installed Edge has another signature (e.g. Play Store). Updating needs an uninstall, which deletes its tabs, logins and settings. Re-run with --wipe to do that."
      fi ;;
    *VERSION_DOWNGRADE*)
      die "the installed Edge is newer than this bundle; downgrade needs an uninstall (--wipe would delete its data)" ;;
    *) die "install failed" ;;
  esac
fi

# 3. Extension and flags. Fresh copy of the extension dir so removed files
#    don't linger; push the files, not the dir, to keep the path exact.
echo "-- pushing CFC extension and flags --"
sh_ "rm -rf $DEVICE_EXT && mkdir -p $DEVICE_EXT"
# adb push reports progress on stderr; keep it quiet and fail loudly instead.
for f in "$STAGE"/cfc-ext/*; do
  "${A[@]}" push "$f" "$DEVICE_EXT/" >/dev/null 2>&1 || die "push failed: $f"
done
"${A[@]}" push "$STAGE/chrome-command-line" "$DEVICE_FLAGS" >/dev/null 2>&1 || die "push failed: flags file"
sh_ chmod 644 "$DEVICE_FLAGS"

# 4. Flag reading for a non-debuggable build, then restart Edge.
sh_ settings put global debug_app "$PKG" >/dev/null
sh_ am force-stop "$PKG"
[ $NO_LAUNCH -eq 1 ] || sh_ am start -n "$PKG/com.microsoft.ruby.Main" >/dev/null

VERSION=$(sh_ dumpsys package "$PKG" | sed -n 's/.*versionName=//p' | head -1)
# Android 13 lists app flags as flags=[...], Android 17 as pkgFlags=[...].
DEBUGGABLE=$(sh_ dumpsys package "$PKG" | awk '/^ *(pkgF|f)lags=\[/ && /DEBUGGABLE/ {d = 1} END {print d ? "yes" : "no"}')
echo "   Edge $VERSION, debuggable: $DEBUGGABLE"

if [ $NO_LAUNCH -eq 1 ]; then
  echo "== Done (not launched): the extension loads the next time Edge starts =="
  exit 0
fi

# Check the extension over CDP: Edge's DevTools socket is chrome_devtools_remote
# (chrome_devtools_remote_<pid> when Chrome holds that name); pick the socket
# whose /json/version names our package. Other apps' *_devtools_remote sockets
# can accept and never answer, hence only chrome_* and the curl timeouts.
if ! command -v curl >/dev/null; then
  echo "   (no curl here: check the extension in Edge's menu > Extensions)"
  exit 0
fi
LOADED=""
for _ in $(seq 1 30); do
  sleep 2
  for sock in $(sh_ cat /proc/net/unix | awk '{print $NF}' | sed -n 's/^@\(chrome_devtools_remote[_0-9]*\)$/\1/p' | sort -u); do
    port=$("${A[@]}" forward tcp:0 "localabstract:$sock" | tr -d '\r')
    if curl -s -m 5 "http://127.0.0.1:$port/json/version" | tr -d ' ' |
       awk -v p="\"Android-Package\":\"$PKG\"" 'index($0, p) {f = 1} END {exit !f}'; then
      curl -s -m 5 "http://127.0.0.1:$port/json/list" | awk -v id="$EXT_ID" 'index($0,id){f=1} END{exit !f}' && LOADED=1
    fi
    "${A[@]}" forward --remove "tcp:$port" >/dev/null 2>&1 || true
    [ -n "$LOADED" ] && break 2
  done
done
if [ -n "$LOADED" ]; then
  echo "== Done: CFC extension $EXT_ID is loaded =="
else
  die "the CFC extension is not listed over CDP. On a fresh install, finish Edge's first-run screens on the phone and re-run this script; otherwise check adb_enabled=1, debug_app=$PKG and $DEVICE_FLAGS"
fi
