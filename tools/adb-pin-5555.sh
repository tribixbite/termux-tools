#!/data/data/com.termux/files/usr/bin/bash
# Keep LAN test phones reachable on a fixed adb port (5555).
#
# Why: an unrooted phone cannot set persist.adb.tcp.port, and its wireless-debugging
# TLS port changes on every adbd restart and every reboot. `adb tcpip 5555` opens a
# fixed listener that survives adbd restarts but NOT a reboot. This script, run from
# cron, restores it: for each phone not answering on :5555 it scans the phone's
# wireless-debugging range, connects through the rotated port (the host is already
# paired, so no code is needed) and re-runs `adb tcpip 5555`.
#
# DHCP moves phones between addresses (the Pixel went .216 -> .149 -> .188). A list line may
# carry the phone's serial (`serial=<ro.serialno>`): when the phone is not at its listed IP,
# the script scans its old /24, then the networks in ~/.config/adb-pin-5555.nets, for paired
# adb endpoints, finds the one with that serial, pins it and rewrites the line with the new IP.
# Serial, not model: two Sagas share a model.
#
# Limit: it needs Wireless debugging to still be ON after the reboot. If the phone
# turned it off, nothing on the host can reach it until someone re-enables it.
#
# Usage: adb-pin-5555.sh [ip ...]   (default: the lines in ~/.config/adb-pin-5555.list,
#        format `<ip> [serial=<serial>] <label...>`)

set -u
LIST="$HOME/.config/adb-pin-5555.list"
LOG="$HOME/.cache/adb-pin-5555.log"
mkdir -p "$(dirname "$LOG")"

# A LAN search for a moved phone takes ~5 min, as long as the cron period: never run two.
exec 9>"$HOME/.cache/adb-pin-5555.lock"
flock -n 9 || exit 0

# Every adb call runs with fd 9 closed. The first `adb connect` can start the adb
# server, which daemonizes and would otherwise inherit the locked fd and hold the
# lock for as long as the server lives: every later run then exited at the flock
# above and nothing was pinned (2026-12-27 → 12-29, until this was found).
adb() { command adb "$@" 9>&-; }
# Same for adb under timeout, which execs the binary and would bypass adb() above.
adb_t() { local secs="$1"; shift; timeout "$secs" adb "$@" 9>&-; }

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

# A phone is "pinned" when a shell command goes through on ip:5555.
pinned() {
    adb_t 6 connect "$1:5555" >/dev/null 2>&1
    adb_t 6 -s "$1:5555" shell true >/dev/null 2>&1
}

# Open wireless-debugging ports (30000-49999 on current Android builds) of one host.
tls_ports() {
    nmap -T4 --min-rate 1000 -p 30000-49999 --open -n -oG - "$1" 2>/dev/null |
        awk -F'Ports: ' '/Ports:/{print $2}' | tr ',' '\n' | awk -F/ '{gsub(/ /,"",$1); if ($1) print $1}'
}

# Serial of the device behind an already connected adb target, empty if no shell.
serial_of() { adb_t 6 -s "$1" shell getprop ro.serialno 2>/dev/null | tr -d '\r'; }

# repin <ip> [serial]: re-open :5555 on the phone at <ip> through its rotated TLS port.
# With a serial, only an endpoint reporting that serial is pinned.
repin() {
    local ip="$1" want="${2:-}" port
    for port in $(tls_ports "$ip"); do
        adb_t 6 connect "$ip:$port" 2>/dev/null | awk '/connected to/{f=1} END{exit !f}' || continue
        if adb_t 6 -s "$ip:$port" shell true >/dev/null 2>&1 &&
           { [ -z "$want" ] || [ "$(serial_of "$ip:$port")" = "$want" ]; }; then
            adb -s "$ip:$port" tcpip 5555 >/dev/null 2>&1
            sleep 4
            adb disconnect "$ip:$port" >/dev/null 2>&1
            if pinned "$ip"; then log "$ip re-pinned to 5555 via $port"; return 0; fi
        fi
        adb disconnect "$ip:$port" >/dev/null 2>&1
    done
    log "$ip not reachable (wireless debugging off, phone asleep off-network, or new IP)"
    return 1
}

# /24s to search for a moved phone: its old lease's network first, then every network in
# $NETS (one "a.b.c.0/24" per line; the LAN has two subnets and phones hop between them).
NETS="$HOME/.config/adb-pin-5555.nets"
search_nets() {
    local old="${1%.*}.0/24"
    echo "$old"
    [ -f "$NETS" ] && awk -v o="$old" '!/^#/ && NF && $1 != o {print $1}' "$NETS"
}

# find_moved <serial> <old ip>: print the LAN IP where the phone with <serial> now answers (on :5555
# or a TLS port, pinning it to :5555 in the second case); nothing if it is not found.
find_moved() {
    local want="$1" net host
    # `ip addr` is denied to app uids, so the networks come from the old lease and $NETS.
    for net in $(search_nets "$2"); do
    for host in $(nmap -sn -n "$net" -oG - 2>/dev/null | awk '/Up$/{print $2}'); do
        if adb_t 3 connect "$host:5555" 2>/dev/null | awk '/connected to/{f=1} END{exit !f}'; then
            if [ "$(serial_of "$host:5555")" = "$want" ]; then echo "$host"; return 0; fi
            adb disconnect "$host:5555" >/dev/null 2>&1
        fi
        [ -n "$(tls_ports "$host")" ] || continue
        if repin "$host" "$want" 2>/dev/null; then echo "$host"; return 0; fi
    done
    done
    return 1
}

# Rewrite the list line holding serial=<serial> to start with <new ip>.
relist() {
    local want="$1" new="$2"
    [ -f "$LIST" ] || return 0
    awk -v s="serial=$want" -v ip="$new" '!/^#/ && index($0, s) {sub(/^[^ \t]+/, ip)} {print}' \
        "$LIST" > "$LIST.tmp" && mv "$LIST.tmp" "$LIST"
}

# Entries as "ip serial" pairs (serial "-" when the line has none).
entries=()
if [ $# -gt 0 ]; then
    for ip in "$@"; do entries+=("$ip -"); done
elif [ -f "$LIST" ]; then
    mapfile -t entries < <(awk '!/^#/ && NF{s="-"; for (i=2;i<=NF;i++) if ($i ~ /^serial=/) s=substr($i,8); print $1, s}' "$LIST")
fi

for entry in "${entries[@]}"; do
    read -r ip serial <<< "$entry"
    [ "$serial" = "-" ] && serial=""
    if pinned "$ip"; then
        # Same IP, but is it still the same phone? A lease can pass to another device.
        [ -z "$serial" ] || [ "$(serial_of "$ip:5555")" = "$serial" ] && continue
        adb disconnect "$ip:5555" >/dev/null 2>&1
    elif repin "$ip" "$serial"; then
        continue
    fi
    [ -n "$serial" ] || continue
    if new="$(find_moved "$serial" "$ip")" && [ -n "$new" ]; then
        log "$serial moved $ip -> $new, pinned to 5555"
        relist "$serial" "$new"
    else
        log "$serial not found on the LAN"
    fi
done
