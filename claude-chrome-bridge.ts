#!/usr/bin/env node
/**
 * Claude Chrome Bridge — WebSocket ↔ Native Messaging bridge
 *
 * Spawns `cli.js --chrome-native-host` as child process, then bridges
 * Chrome Native Messaging protocol (4-byte LE length prefix + JSON on
 * stdin/stdout) to a WebSocket server on ws://127.0.0.1:18963.
 *
 * This allows an Edge Android extension (or any WS client) to act as
 * the Chrome extension that normally communicates via Native Messaging.
 *
 * Architecture:
 *   Edge ext ←WS→ bridge ←stdio→ native host ←unix socket→ MCP server ←→ Claude
 */

import { resolve, dirname } from "path";
import { inflateSync, deflateSync } from "node:zlib";
import { handleMcpHttp } from "./bridge/src/cli";
import {
  IS_BUN,
  fileExists,
  readFileText,
  getFileSize,
  createFileStream,
  runSync,
  runDetached,
  spawnProcess,
  createBridgeServer,
  type BridgeWebSocket,
  type BridgeServer,
  type SpawnedProcess,
} from "./compat";
// --- Configuration -----------------------------------------------------------

// Read version from extension manifest — single source of truth
// import.meta.dir is Bun-only; dirname(import.meta.url) works on both
const SCRIPT_DIR = IS_BUN
  ? (globalThis as any).Bun.main ? dirname((globalThis as any).Bun.main) : dirname(new URL(import.meta.url).pathname)
  : dirname(new URL(import.meta.url).pathname);
const MANIFEST_PATH = resolve(SCRIPT_DIR, "edge-claude-ext/manifest.json");
const BRIDGE_VERSION: string = (() => {
  try {
    const { readFileSync } = require("fs");
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf-8"));
    return manifest.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
const WS_PORT = parseInt(process.env.BRIDGE_PORT ?? "18963", 10);
const WS_HOST = "127.0.0.1"; // localhost only for security
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN ?? ""; // optional shared secret
const MAX_MESSAGE_SIZE = 1_048_576; // 1 MiB, matches cli.js zmA constant
const RECONNECT_DELAY_MS = 2_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

// Resolve Termux binary paths — MCP-spawned processes may lack PATH entries
const TERMUX_PREFIX = "/data/data/com.termux/files/usr";
const TERMUX_BIN = `${TERMUX_PREFIX}/bin`;
const ADB_PATH = `${TERMUX_BIN}/adb`;

// Auto-detect ADB serial for multi-device environments.
// ANDROID_SERIAL env var doesn't work with some adb builds when value contains ':'
// (IP:port format), so we must pass -s explicitly.
// Re-resolves dynamically so stale serials (offline devices) are dropped.
let _adbSerial = "";
let _adbSerialTs = 0;
const ADB_SERIAL_TTL_MS = 30_000; // re-check every 30s

function getAdbSerial(): string {
  // Explicit selection must never fall back to another connected phone.
  if (process.env.BRIDGE_ADB_SERIAL) return process.env.BRIDGE_ADB_SERIAL;
  const now = Date.now();
  if (now - _adbSerialTs < ADB_SERIAL_TTL_MS) return _adbSerial;
  _adbSerialTs = now;
  // Cap each adb call at 3s; ADB can wedge during wireless rotation and would
  // otherwise block the bridge process's event loop on a sync call.
  const ADB_CALL_TIMEOUT_MS = 3_000;
  try {
    const result = runSync([ADB_PATH, "devices"], { timeoutMs: ADB_CALL_TIMEOUT_MS });
    const lines = result.stdout.toString().trim().split("\n")
      .filter(l => l.endsWith("\tdevice"));
    if (lines.length <= 1) { _adbSerial = lines[0]?.split("\t")[0] ?? ""; return _adbSerial; }
    // Multiple devices: the bridge normally runs on the phone it automates, so
    // prefer the serial whose per-boot UUID matches this device's. Otherwise a
    // LAN phone that also runs Edge Canary could be picked, and freezer sweeps
    // and CDP forwards would act on the wrong device.
    const localBootId = readLocalBootId();
    if (localBootId) {
      for (const line of lines) {
        const serial = line.split("\t")[0];
        const check = runSync([ADB_PATH, "-s", serial, "shell", "cat", "/proc/sys/kernel/random/boot_id"], { timeoutMs: ADB_CALL_TIMEOUT_MS });
        if (check.exitCode === 0 && check.stdout.toString().trim() === localBootId) { _adbSerial = serial; return _adbSerial; }
      }
    }
    // Fallback: the first device running Edge Canary
    for (const line of lines) {
      const serial = line.split("\t")[0];
      const check = runSync([ADB_PATH, "-s", serial, "shell", "pidof", "com.microsoft.emmx.canary"], { timeoutMs: ADB_CALL_TIMEOUT_MS });
      if (check.exitCode === 0 && check.stdout.toString().trim()) { _adbSerial = serial; return _adbSerial; }
    }
    _adbSerial = lines[0]?.split("\t")[0] ?? "";
    return _adbSerial;
  } catch { _adbSerial = ""; return _adbSerial; }
}

/** This device's per-boot UUID (world-readable), or "" when unavailable. */
function readLocalBootId(): string {
  try {
    const { readFileSync } = require("fs");
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
  } catch {
    return "";
  }
}

/** Build an adb command array, inserting -s <serial> when multiple devices present */
function adb(...args: string[]): string[] {
  const serial = getAdbSerial();
  return serial ? [ADB_PATH, "-s", serial, ...args] : [ADB_PATH, ...args];
}

// NOTE: termux-notification/termux-toast can't be used from Bun — the termux-api-broadcast
// binary's abstract Unix socket IPC fails (Termux:API app never connects back to the socket).
// Use adbNotify() instead which calls `adb shell cmd notification`.

/**
 * Post an Android notification via ADB `cmd notification`.
 * Bun's process spawning breaks termux-api's socket IPC (the Termux:API app
 * never connects back to the abstract Unix socket created by termux-api-broadcast).
 * Using ADB's `cmd notification` bypasses this entirely — it runs as the shell
 * user and uses Android's NotificationManager directly.
 * @param tag - notification tag (for updating/removing)
 * @param title - notification title
 * @param text - notification body text
 */
function adbNotify(tag: string, title: string, text: string): void {
  try {
    runDetached(adb("shell", "cmd", "notification", "post", "-t", title, tag, text));
  } catch {
    // ADB may not be connected — non-fatal
  }
}

// TODO: `cmd notification` has no cancel/remove subcommand. Notifications auto-dismiss on tap.
// When DND is off these work. When DND is on they may be suppressed (shell_cmd channel).
// Ideally we'd use termux-notification (ongoing, buttons, actions) but Bun's process spawning
// breaks termux-api-broadcast's abstract Unix socket IPC. See commit history for investigation.

// Resolve Claude Code's cli.js — the binary that implements `--chrome-native-host`.
// NOTE: this must be Claude Code's own cli.js (@anthropic-ai/claude-code), NOT this
// repo's bridge cli.js. Our bridge cli.js has no `--chrome-native-host` handler, so
// spawning it falls through to the help banner — which the parent then misreads as a
// native-messaging frame ("Invalid native message length") and the host exit→restart
// loops forever. The canonical source of truth is Claude Code's native-host wrapper,
// which it regenerates to point at whichever cli.js the active install uses.
const NATIVE_HOST_WRAPPER = resolve(
  process.env.HOME ?? "~",
  ".claude/chrome/chrome-native-host"
);
const BUN_GLOBAL_CLI = resolve(
  process.env.HOME ?? "~",
  ".bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js"
);
const NPM_GLOBAL_CLI = resolve(
  process.env.HOME ?? "~",
  ".npm/lib/node_modules/@anthropic-ai/claude-code/cli.js"
);
const CLI_PATH = (() => {
  const { existsSync, readFileSync } = require("fs");
  // Preferred: parse the cli.js path out of Claude Code's own native-host wrapper.
  // The wrapper is generated as: exec "<node>" "<cli.js>" --chrome-native-host
  if (existsSync(NATIVE_HOST_WRAPPER)) {
    try {
      const wrapper = readFileSync(NATIVE_HOST_WRAPPER, "utf-8");
      const m = wrapper.match(/"([^"]*cli\.js)"\s+--chrome-native-host/);
      if (m && existsSync(m[1])) return m[1];
    } catch {
      // fall through to known install locations
    }
  }
  for (const p of [BUN_GLOBAL_CLI, NPM_GLOBAL_CLI]) {
    if (existsSync(p)) return p;
  }
  // Last resort: try to find via which
  const result = runSync(["which", "claude"]);
  if (result.success) {
    const claudeBin = result.stdout.toString().trim();
    // claude binary is usually a wrapper; cli.js is in the same package
    const resolved = resolve(dirname(claudeBin), "../lib/node_modules/@anthropic-ai/claude-code/cli.js");
    if (existsSync(resolved)) return resolved;
  }
  return BUN_GLOBAL_CLI; // fallback, may fail at runtime
})();

// Resolve runtime binary (bun or node) for spawning the native host subprocess.
// On Bun: use bun. On Node: use node.
function findRuntime(): string {
  const { existsSync } = require("fs");
  if (IS_BUN) {
    // Use `bun` wrapper script which handles glibc runner setup via `grun`.
    const candidates = [
      resolve(process.env.HOME ?? "~", ".bun/bin/bun"),
      "/data/data/com.termux/files/home/.bun/bin/bun",
      "/usr/local/bin/bun",
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return "bun"; // hope it's in PATH
  }
  // On Node, use the current process executable
  return process.execPath;
}
const RUNTIME_PATH = findRuntime();

// --- Logging -----------------------------------------------------------------

type LogLevel = "debug" | "info" | "warn" | "error";
const LOG_LEVEL: LogLevel = (process.env.BRIDGE_LOG_LEVEL as LogLevel) ?? "info";
const LOG_PRIORITY: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function log(level: LogLevel, msg: string, ...args: unknown[]): void {
  if (LOG_PRIORITY[level] < LOG_PRIORITY[LOG_LEVEL]) return;
  const ts = new Date().toISOString();
  const prefix = `[${ts}] [bridge:${level}]`;
  if (level === "error") console.error(prefix, msg, ...args);
  else console.log(prefix, msg, ...args);
}

// --- Native Messaging Protocol -----------------------------------------------

/** Encode a JSON string into native messaging format (4-byte LE length + UTF-8) */
function encodeNativeMessage(json: string): Buffer {
  const body = Buffer.from(json, "utf-8");
  if (body.length > MAX_MESSAGE_SIZE) {
    throw new Error(`Message too large: ${body.length} > ${MAX_MESSAGE_SIZE}`);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Stateful decoder for native messaging protocol.
 * Feed chunks via append(), collect parsed JSON strings via drain().
 */
class NativeMessageDecoder {
  private buffer = Buffer.alloc(0);

  append(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
  }

  /** Drain all complete messages from the buffer */
  drain(): string[] {
    const messages: string[] = [];
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32LE(0);
      if (len === 0 || len > MAX_MESSAGE_SIZE) {
        log("error", `Invalid native message length: ${len}, discarding buffer`);
        this.buffer = Buffer.alloc(0);
        break;
      }
      if (this.buffer.length < 4 + len) break; // incomplete message
      const body = this.buffer.subarray(4, 4 + len);
      this.buffer = this.buffer.subarray(4 + len);
      messages.push(body.toString("utf-8"));
    }
    return messages;
  }
}

// --- CDP (Chrome DevTools Protocol) over ADB ---------------------------------

/** Port used for ADB forward to Edge's DevTools socket */
const CDP_PORT = parseInt(process.env.CDP_PORT ?? "9223", 10);
/** How often to re-check Edge PID for reconnection (ms) */
const CDP_PID_CHECK_INTERVAL_MS = 30_000;
/** Max exponential backoff reconnect attempts before falling back to PID timer */
const CDP_MAX_BACKOFF_ATTEMPTS = 10;
/** CDP target cache staleness threshold (ms) */
const CDP_TARGET_CACHE_TTL_MS = 10_000;
/** CDP WebSocket message timeout (ms) */
const CDP_TIMEOUT_MS = 15_000;
/** Process-name prefix of every Edge process: the browser (main) process, its
 *  :privileged_process (GPU/network) and the :sandboxed_process tab renderers.
 *  With the screen off Android froze the MAIN process too (Pixel 8 Pro,
 *  GrapheneOS, Edge 162): the extension's bridge connection and the DevTools
 *  socket live there, so every tool timed out until it was thawed. */
const EDGE_RENDERER_PREFIX = "com.microsoft.emmx.canary";
/** Edge Canary's package; DevTools endpoints of any other browser are rejected. */
const EDGE_PACKAGE = "com.microsoft.emmx.canary";
/** Minimum gap between renderer freezer sweeps; a new renderer is only frozen
 *  after ~40-60 s in the cached state, so a 10 s sweep cannot miss one. */
const RENDERER_THAW_INTERVAL_MS = 10_000;
/** Cap on the adb shell call of one sweep */
const RENDERER_THAW_TIMEOUT_MS = 5_000;
/** How long a page gets to answer a liveness probe before it counts as frozen */
const PAGE_PROBE_TIMEOUT_MS = 1_500;
/** Wake a tab Edge has frozen with Page.bringToFront (shows Edge on screen for
 *  a moment, then refocuses the previous app) when thawing the renderer was not
 *  enough. On by default; BRIDGE_WAKE_FROZEN_TABS=0 makes such tools fail fast. */
const WAKE_FROZEN_TABS = process.env.BRIDGE_WAKE_FROZEN_TABS !== "0";
/** Minimum gap between two wakes, so a burst of tool calls cannot flicker the screen */
const WAKE_MIN_INTERVAL_MS = 5_000;
/** Start Edge again (on screen for a moment, then the previous app returns) when a
 *  tool request finds it killed. On by default; BRIDGE_RELAUNCH_EDGE=0 answers 503 instead. */
const RELAUNCH_EDGE = process.env.BRIDGE_RELAUNCH_EDGE !== "0";
/** How long a tool request waits for the extension of a still-running Edge to reconnect */
const EXTENSION_RECONNECT_WAIT_MS = 15_000;
/** How long a relaunched Edge gets to load the extension and connect (cold start
 *  took ~14 s on the S25 Ultra under load, 2026-12-03) */
const EDGE_RELAUNCH_WAIT_MS = 30_000;
/** How long to wait for a relaunched Edge's browser process to appear */
const EDGE_PROCESS_START_WAIT_MS = 10_000;
/** Time Edge stays in front after its process appears, so its activity is
 *  created before the previous app is brought back */
const EDGE_ACTIVITY_SETTLE_MS = 1_500;
/** Minimum gap between relaunches, so a crash-looping Edge cannot take over the screen */
const EDGE_RELAUNCH_MIN_INTERVAL_MS = 30_000;
/** Resolves only when the page's task queues run (a frozen page never answers) */
const MESSAGE_CHANNEL_PROBE =
  "new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(1); c.port2.postMessage(0); })";
/** Extension tools that run inside the page and therefore stall on a frozen one */
const EXTENSION_PAGE_TOOLS = new Set(["get_page_text", "read_page", "find", "form_input"]);

/**
 * Manages CDP connection to Edge Android via ADB.
 *
 * Discovery flow:
 * 1. Get Edge PID via `adb shell pidof com.microsoft.emmx.canary`
 * 2. Forward tcp:9223 → localabstract:chrome_devtools_remote_<PID>
 * 3. Connect browser-level WebSocket (not page-level — page endpoints timeout for backgrounded tabs)
 * 4. Use Target.attachToTarget + Runtime.evaluate with sessionId for tab-specific JS execution
 *
 * Falls back gracefully when ADB is unavailable — extension DOM evaluator handles it.
 */
/** One pen sample in viewport CSS pixels; time is relative to stroke start. */
export interface PenPoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  timeMs: number;
}

/** Validate the complete stroke before sending any input to the browser. */
export function validatePenPoints(value: unknown): PenPoint[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 512) {
    throw new Error("points must contain 1–512 pen samples");
  }
  let previousTime = 0;
  return value.map((item: unknown, index: number) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`points[${index}] must be an object`);
    }
    const p = item as Record<string, unknown>;
    const number = (key: string, min: number, max: number, fallback?: number): number => {
      const v = p[key] === undefined ? fallback : p[key];
      if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
        throw new Error(`points[${index}].${key} must be finite and within ${min}…${max}`);
      }
      return v;
    };
    const point: PenPoint = {
      x: number("x", 0, 100000), y: number("y", 0, 100000),
      pressure: number("pressure", 0, 1),
      tiltX: number("tiltX", -90, 90, 0), tiltY: number("tiltY", -90, 90, 0),
      twist: number("twist", 0, 359, 0), timeMs: number("timeMs", 0, 20000, index * 8),
    };
    if (point.timeMs < previousTime) throw new Error("Sample times must be nondecreasing");
    previousTime = point.timeMs;
    return point;
  });
}

/** Send a trusted CDP pen stroke, with best-effort release even on failed moves. */
export async function sendPenPoints(
  points: readonly PenPoint[],
  send: (params: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  const start = performance.now();
  let last = points[0];
  let pressed = false;
  let failure: unknown;
  try {
    for (let index = 0; index < points.length; index++) {
      const point = points[index];
      const delay = point.timeMs - (performance.now() - start);
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (performance.now() - start > 25000) throw new Error("Pen stroke exceeded 25 seconds; remaining samples cancelled");
      last = point;
      // Mark pressed before awaiting: a timed-out press may already have landed.
      pressed = true;
      await send({
        type: index === 0 ? "mousePressed" : "mouseMoved",
        x: point.x, y: point.y, force: point.pressure,
        tiltX: point.tiltX, tiltY: point.tiltY, twist: point.twist,
        pointerType: "pen", button: "left", buttons: 1, clickCount: 1,
      });
    }
  } catch (error) {
    failure = error;
  } finally {
    if (pressed) {
      try {
        await send({
          type: "mouseReleased", x: last.x, y: last.y, force: 0,
          tiltX: last.tiltX, tiltY: last.tiltY, twist: last.twist,
          pointerType: "pen", button: "left", buttons: 0, clickCount: 1,
        });
      } catch (error) {
        failure = new Error(`${failure ? String(failure) + "; " : ""}Pen release failed: ${String(error)}`);
      }
    }
  }
  if (failure) throw failure;
}

class CdpManager {
  private penBusy = false;
  private ws: WebSocket | null = null;
  private edgePid: number | null = null;
  private state: "disconnected" | "connecting" | "connected" = "disconnected";
  private msgId = 0;
  /** Pending CDP JSON-RPC responses keyed by message id */
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  /** Extension tabId → CDP targetId mapping */
  private tabTargetMap = new Map<number, string>();
  /** Extension tabId → URL cache (populated from tabs_context_mcp responses) */
  private tabUrlCache = new Map<number, string>();
  /** CDP targetId → sessionId for attached targets */
  private sessionMap = new Map<string, string>();
  /** Last time targets were fetched */
  private targetsLastFetched = 0;
  /** Cached CDP targets */
  private cachedTargets: Array<{ targetId: string; url: string; title: string; type: string }> = [];
  /** PID recheck interval handle (active when connected) */
  private pidCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** Reconnect interval handle (active when disconnected) */
  private reconnectTimer: ReturnType<typeof setInterval> | null = null;
  /** Exponential backoff reconnect attempts counter */
  private reconnectBackoffAttempts = 0;
  /** Exponential backoff timer handle */
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sessions where Network domain has been enabled */
  private networkEnabledSessions = new Set<string>();
  /** Network request events per sessionId */
  private networkEvents = new Map<string, Array<{ url: string; method: string; statusCode: number; type: string; timestamp: number }>>();
  /** In-flight Target.attachToTarget calls by targetId, so concurrent callers share one session */
  private attaching = new Map<string, Promise<string>>();
  /** Incremented whenever the CDP socket closes; invalidates in-flight attaches */
  private wsCloseCount = 0;

  /** Attempt connection — safe to call multiple times, no-op if already connected */
  async connect(): Promise<boolean> {
    if (this.state === "connected" && this.ws?.readyState === WebSocket.OPEN) return true;
    if (this.state === "connecting") return false;

    this.state = "connecting";
    try {
      // Step 1: find Edge PID (local pidof first, then ADB fallback)
      this.edgePid = this.getEdgePid();
      if (isNaN(this.edgePid)) {
        log("debug", "CDP: Edge not running or ADB unavailable");
        this.state = "disconnected";
        return false;
      }

      // Step 2: set up ADB port forward and verify via /json/version
      // Edge Android uses `chrome_devtools_remote` (no PID suffix) unlike Chrome which uses `_$PID`.
      // `adb forward` returns exit code 0 even for non-existent sockets, so we must verify each attempt.
      // Skip redundant adb forward if an existing forward to the right PID is still active
      const existingForward = this.checkExistingForward();
      const socketCandidates = [
        `chrome_devtools_remote_${this.edgePid}`, // Chrome convention (PID-suffixed)
        "chrome_devtools_remote",                  // Edge Android convention (plain)
      ];
      let versionData: Record<string, string> | null = null;

      if (existingForward) {
        // Verify the existing forward is still working and still reaches Edge
        versionData = await this.fetchEdgeVersion();
        if (versionData) {
          log("debug", `CDP: reusing existing ADB forward on port ${CDP_PORT}`);
        } else {
          // Stale, or pointing at another browser — remove and re-establish below
          runSync(adb("forward", "--remove", `tcp:${CDP_PORT}`));
        }
      }

      if (!versionData) {
        for (const socketName of socketCandidates) {
          const fwdResult = runSync(
            adb("forward", `tcp:${CDP_PORT}`, `localabstract:${socketName}`)
          );
          if (fwdResult.exitCode !== 0) continue;
          versionData = await this.fetchEdgeVersion(socketName);
          if (versionData) {
            log("info", `CDP: Edge version — ${versionData["Browser"] ?? "unknown"}, pkg: ${versionData["Android-Package"] ?? "unknown"} (socket: ${socketName})`);
            break;
          }
          // Dead socket or another browser's — remove forward and try next
          runSync(adb("forward", "--remove", `tcp:${CDP_PORT}`));
        }
      }
      if (!versionData) {
        log("warn", "CDP: no working DevTools socket found");
        this.state = "disconnected";
        return false;
      }

      // Step 4: connect browser-level WebSocket
      // Use the webSocketDebuggerUrl from /json/version, or construct it
      const wsUrl = versionData.webSocketDebuggerUrl?.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${CDP_PORT}`)
        ?? `ws://127.0.0.1:${CDP_PORT}/devtools/browser`;

      await this.connectWebSocket(wsUrl);

      // Connection succeeded — reset backoff, stop reconnect timer, start PID recheck
      this.reconnectBackoffAttempts = 0;
      this.cancelBackoff();
      this.stopReconnectTimer();
      if (!this.pidCheckTimer) {
        this.pidCheckTimer = setInterval(() => this.recheckPid(), CDP_PID_CHECK_INTERVAL_MS);
      }

      this.state = "connected";
      log("info", `CDP: connected to Edge (PID ${this.edgePid}) on port ${CDP_PORT}`);
      return true;
    } catch (err) {
      log("warn", `CDP: connect failed — ${(err as Error).message}`);
      this.state = "disconnected";
      return false;
    }
  }

  /**
   * GET /json/version through the CDP forward; null unless it answers and the
   * browser behind it is Edge. Chrome also listens on the plain
   * `chrome_devtools_remote` socket when it runs with USB debugging on, and
   * without this check the bridge attached to Chrome (2026-12-20: every
   * javascript_tool call failed with "no target found" for Edge's tabs).
   */
  private async fetchEdgeVersion(socketName?: string): Promise<Record<string, string> | null> {
    try {
      const resp = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(3000) });
      const data = await resp.json() as Record<string, string>;
      const pkg = data["Android-Package"];
      if (pkg && pkg !== EDGE_PACKAGE) {
        log("debug", `CDP: ${socketName ?? "forwarded socket"} belongs to ${pkg}, not Edge; skipping`);
        return null;
      }
      return data;
    } catch {
      return null;
    }
  }

  /** Connect WebSocket to browser-level endpoint */
  private connectWebSocket(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("CDP WebSocket connection timeout"));
      }, CDP_TIMEOUT_MS);

      this.ws = new WebSocket(url);

      this.ws.addEventListener("open", () => {
        clearTimeout(timeout);
        log("debug", `CDP: WebSocket open to ${url}`);
        resolve();
      });

      this.ws.addEventListener("error", (ev) => {
        clearTimeout(timeout);
        log("error", `CDP: WebSocket error`);
        reject(new Error("CDP WebSocket error"));
      });

      this.ws.addEventListener("close", () => {
        log("info", "CDP: WebSocket closed");
        this.state = "disconnected";
        this.ws = null;
        this.sessionMap.clear();
        this.tabTargetMap.clear();
        // Sessions die with the connection; drop their records.
        this.wsCloseCount++;
        this.networkEnabledSessions.clear();
        this.networkEvents.clear();
        this.attaching.clear();
        // Immediately reject all in-flight CDP commands so callers don't hang
        // waiting for individual 15s timeouts
        if (this.pending.size > 0) {
          log("warn", `CDP: rejecting ${this.pending.size} pending commands on WS close`);
          this.pending.forEach((p) => {
            clearTimeout(p.timer);
            p.reject(new Error("CDP WebSocket closed"));
          });
          this.pending.clear();
        }
        // Auto-reconnect with exponential backoff
        this.scheduleExpBackoff();
      });

      this.ws.addEventListener("message", (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown> };
          if (typeof data.id === "number") {
            // Response to a pending command (must be numeric — CDP events with
            // string IDs or undefined should not match pending commands)
            const p = this.pending.get(data.id);
            if (p) {
              clearTimeout(p.timer);
              this.pending.delete(data.id);
              if (data.error) p.reject(new Error(data.error.message));
              else p.resolve(data.result);
            }
          }
          // A closed tab or swapped renderer detaches its session; drop our
          // records of it so the maps track only live sessions.
          if (data.method === "Target.detachedFromTarget") {
            const p = data.params as { sessionId?: string; targetId?: string } | undefined;
            if (p?.sessionId) this.forgetSession(p.sessionId, p.targetId);
          }
          // Handle CDP events (Network responses, etc.)
          if (data.method === "Network.responseReceived") {
            const sessionId = (data as Record<string, unknown>).sessionId as string | undefined;
            if (sessionId) {
              const p = data.params as Record<string, unknown>;
              const resp = p.response as Record<string, unknown> | undefined;
              if (!this.networkEvents.has(sessionId)) {
                // Evict oldest session if at capacity (LRU via Map insertion order)
                if (this.networkEvents.size >= 20) {
                  const oldestKey = this.networkEvents.keys().next().value;
                  if (oldestKey) this.networkEvents.delete(oldestKey);
                }
                this.networkEvents.set(sessionId, []);
              }
              const buf = this.networkEvents.get(sessionId)!;
              buf.push({
                url: (resp?.url as string) ?? "",
                method: (resp?.requestMethod as string) ?? "GET",
                statusCode: (resp?.status as number) ?? 0,
                type: (p.type as string) ?? "other",
                timestamp: Date.now(),
              });
              if (buf.length > 200) buf.shift(); // ring buffer (200 per session, 20 sessions max)
            }
          }
        } catch {
          log("debug", "CDP: unparseable message");
        }
      });
    });
  }

  /** Send a CDP command and await its response. Tries one reconnect if disconnected. */
  async sendCommand(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    // Pre-command health check — try one reconnect if not connected
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      log("debug", `CDP: sendCommand(${method}) — not connected, attempting reconnect`);
      const ok = await this.connect();
      if (!ok) throw new Error("CDP not connected");
    }

    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("CDP not connected"));
        return;
      }

      const id = ++this.msgId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });

      const msg: Record<string, unknown> = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
    });
  }

  /** Execute JavaScript on a specific tab via CDP */
  async evaluateJS(code: string, tabId?: number): Promise<{ result?: string; error?: string }> {
    if (!this.isAvailable()) {
      const connected = await this.connect();
      if (!connected) return { error: "CDP not available" };
    }

    try {
      // Resolve tabId to CDP targetId
      const targetId = await this.resolveTarget(tabId);
      if (!targetId) {
        return { error: `CDP: no target found for tab ${tabId ?? "active"}` };
      }

      const sessionId = await this.attachSession(targetId);

      // Enable the Network domain for request tracking (read_network_requests).
      // Only URL/method/status are read, never bodies, so ask the renderer to
      // retain no payloads: without limits Chromium keeps up to 10 MB of response
      // bodies (5 MB per resource) per attached tab on Android, for the session's life.
      if (!this.networkEnabledSessions.has(sessionId)) {
        try {
          await this.sendCommand("Network.enable", {
            maxTotalBufferSize: 0,
            maxResourceBufferSize: 0,
            maxPostDataSize: 0,
          }, sessionId);
          this.networkEnabledSessions.add(sessionId);
        } catch { /* non-critical — network tracking is best-effort */ }
      }

      // Execute via Runtime.evaluate
      const evalResult = await this.sendCommand("Runtime.evaluate", {
        expression: code,
        returnByValue: true,
        awaitPromise: true,
        // Allow accessing async results
        generatePreview: false,
        userGesture: true,
      }, sessionId) as {
        result?: { type: string; value?: unknown; description?: string; subtype?: string };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      };

      if (evalResult.exceptionDetails) {
        const excMsg = evalResult.exceptionDetails.exception?.description
          ?? evalResult.exceptionDetails.text
          ?? "Unknown error";
        return { error: excMsg };
      }

      const r = evalResult.result;
      if (!r) return { result: "undefined" };

      // Format result as string
      if (r.type === "undefined") return { result: "undefined" };
      if (r.value !== undefined) return { result: JSON.stringify(r.value) };
      if (r.description) return { result: r.description };
      return { result: String(r) };
    } catch (err) {
      const message = (err as Error).message;
      // A thawed but hidden tab still answers synchronous code; a timeout here
      // usually means the code awaited something a hidden tab defers.
      const hint = message.startsWith("CDP timeout")
        ? " (if the code awaited setTimeout, requestAnimationFrame or a MessageChannel-based library: a hidden tab — Edge not in the foreground — defers those; its side effects may still happen later)"
        : "";
      return { error: `CDP eval failed: ${message}${hint}` };
    }
  }

  /** Resolve an extension tabId to a CDP targetId by URL matching */
  private async resolveTarget(tabId?: number): Promise<string | null> {
    // Refresh target list if stale
    if (Date.now() - this.targetsLastFetched > CDP_TARGET_CACHE_TTL_MS) {
      await this.refreshTargets();
    }

    // If we have a cached mapping, use it
    if (tabId !== undefined && this.tabTargetMap.has(tabId)) {
      log("debug", `CDP: resolveTarget(${tabId}) → cached ${this.tabTargetMap.get(tabId)!.slice(0, 16)}...`);
      return this.tabTargetMap.get(tabId)!;
    }

    // Try URL matching
    if (tabId !== undefined) {
      let target = this.matchTabByUrl(tabId);
      if (!target && this.tabUrlRefresher) {
        // Unknown or stale URL (a tab created or navigated since the last
        // tabs_context_mcp): ask the extension for current URLs, then retry.
        await this.tabUrlRefresher();
        await this.refreshTargets();
        target = this.matchTabByUrl(tabId);
      }
      if (target) {
        this.tabTargetMap.set(tabId, target);
        return target;
      }
      // A specific tab was requested: never guess. Falling back to the first
      // page here ran scripts and clicks in an unrelated tab of the user's.
      log("warn", `CDP: no target found for tab ${tabId} (url ${this.tabUrlCache.get(tabId) ?? "unknown"})`);
      return null;
    }

    // No tab given: fall back to first page target (best guess for active tab)
    const firstPage = this.cachedTargets.find((t) => t.type === "page");
    log("debug", `CDP: resolveTarget(${tabId ?? "none"}) → fallback to first page: ${firstPage?.url ?? "none"}`);
    return firstPage?.targetId ?? null;
  }

  /** Asks the extension for current tab URLs (fills tabUrlCache); set by the server */
  private tabUrlRefresher: (() => Promise<void>) | null = null;

  setTabUrlRefresher(refresher: () => Promise<void>): void {
    this.tabUrlRefresher = refresher;
  }

  /**
   * Target for an extension tab by its cached URL. When several page targets
   * share the URL (the same page open twice), prefer one not already mapped to
   * a different tab.
   */
  private matchTabByUrl(tabId: number): string | null {
    const tabUrl = this.tabUrlCache.get(tabId);
    if (!tabUrl) return null;
    const candidates = this.cachedTargets.filter((t) => t.url === tabUrl && t.type === "page");
    if (candidates.length === 0) return null;
    const claimed = new Set(
      [...this.tabTargetMap].filter(([otherTab]) => otherTab !== tabId).map(([, targetId]) => targetId),
    );
    return (candidates.find((t) => !claimed.has(t.targetId)) ?? candidates[0]).targetId;
  }

  /** Fetch CDP targets via Target.getTargets (not /json/list — those IDs differ) */
  private async refreshTargets(): Promise<void> {
    try {
      const result = await this.sendCommand("Target.getTargets") as {
        targetInfos: Array<{ targetId: string; url: string; title: string; type: string }>;
      };
      this.cachedTargets = result.targetInfos;
      this.targetsLastFetched = Date.now();

      // Rebuild tab → targetId mappings, dropping ones whose target is gone
      for (const tabId of this.tabUrlCache.keys()) {
        const target = this.matchTabByUrl(tabId);
        if (target) this.tabTargetMap.set(tabId, target);
        else this.tabTargetMap.delete(tabId);
      }
    } catch (err) {
      log("debug", `CDP: refreshTargets failed — ${(err as Error).message}`);
    }
  }

  /** Cache tab URL from tabs_context_mcp responses for CDP target mapping */
  cacheTabUrl(tabId: number, url: string): void {
    this.tabUrlCache.set(tabId, url);
    // Invalidate stale target mapping
    this.tabTargetMap.delete(tabId);
  }

  /** Get buffered network requests, optionally filtered by tab/time/type */
  getNetworkRequests(tabId?: number, since?: number, typeFilter?: string): Array<{ url: string; method: string; statusCode: number; type: string; timestamp: number }> {
    // Collect events from all sessions (or the session for the given tab)
    let allEvents: Array<{ url: string; method: string; statusCode: number; type: string; timestamp: number }> = [];
    if (tabId !== undefined) {
      const targetId = this.tabTargetMap.get(tabId);
      const sessionId = targetId ? this.sessionMap.get(targetId) : undefined;
      if (sessionId) allEvents = this.networkEvents.get(sessionId) ?? [];
    } else {
      for (const events of this.networkEvents.values()) allEvents = allEvents.concat(events);
    }

    if (since) allEvents = allEvents.filter((e) => e.timestamp > since);
    if (typeFilter) allEvents = allEvents.filter((e) => e.type === typeFilter);
    return allEvents.slice(-100);
  }

  /** Resize viewport via CDP Emulation.setDeviceMetricsOverride */
  async setDeviceMetrics(width: number, height: number, tabId?: number): Promise<{ result?: string; error?: string }> {
    if (!this.isAvailable()) return { error: "CDP not available" };
    try {
      const targetId = await this.resolveTarget(tabId);
      if (!targetId) return { error: "No CDP target" };
      const sessionId = await this.attachSession(targetId);
      await this.sendCommand("Emulation.setDeviceMetricsOverride", {
        width, height, deviceScaleFactor: 0, mobile: true,
      }, sessionId);
      return { result: `Viewport set to ${width}×${height} via CDP Emulation` };
    } catch (err) {
      return { error: `CDP resize failed: ${(err as Error).message}` };
    }
  }

  /**
   * Capture a PNG screenshot.
   *
   * Preferred path — CDP `Page.captureScreenshot`: captures the tab's own
   * renderer surface (the actual page content), so it works even when the Edge
   * app is backgrounded. `Page.bringToFront` is REQUIRED first: a backgrounded
   * renderer has no compositor surface and `captureScreenshot` fails with
   * "Internal error" until the tab is the active one. bringToFront DOES bring
   * the Edge app to the foreground on Edge 154 Android (measured 2026-11-25:
   * focus moved from RustDesk and from Termux to ChromeTabbedActivity), so a
   * screenshot taken while the user is in another app briefly takes over the
   * screen; the previously focused activity is started again after capture
   * (not possible for the lock screen or notification shade).
   *
   * Fallback — ADB `screencap`: grabs the whole device screen (so Edge must be
   * foregrounded to show the page). Used only when CDP is unavailable or the
   * renderer can't produce a frame.
   */
  async captureScreenshot(tabId?: number): Promise<{ data?: string; error?: string; final?: boolean }> {
    // Preferred: CDP page-content screenshot (works with Edge backgrounded).
    if (this.isAvailable()) {
      let targetId: string | null = null;
      try {
        targetId = await this.resolveTarget(tabId);
        if (targetId) {
          const sessionId = await this.attachSession(targetId);
          // Wake the renderer so a backgrounded tab can produce a frame. This
          // brings the Edge app forward, so refocus the previous app after.
          const before = this.readDeviceState();
          let shot: { data?: string };
          try {
            try { await this.sendCommand("Page.bringToFront", {}, sessionId); } catch { /* non-fatal */ }
            shot = await this.sendCommand("Page.captureScreenshot", { format: "png" }, sessionId) as { data?: string };
          } finally {
            this.refocus(before, "captured screenshot");
          }
          if (shot?.data) {
            log("info", `CDP: Page.captureScreenshot captured ~${Math.round(shot.data.length * 3 / 4)} bytes`);
            return { data: normalizeScreenshot(shot.data) };
          }
        }
      } catch (err) {
        // Drop the possibly-stale session so the next attempt re-attaches, then
        // fall back to ADB screencap below. Detach it too: if it is still alive,
        // forgetting it alone would leave an orphan session in the renderer.
        const stale = targetId ? this.sessionMap.get(targetId) : undefined;
        if (stale) {
          this.forgetSession(stale, targetId ?? undefined);
          this.sendCommand("Target.detachFromTarget", { sessionId: stale }).catch(() => { /* already gone */ });
        }
        log("debug", `CDP: Page.captureScreenshot failed, falling back to ADB screencap — ${(err as Error).message}`);
      }
    }

    // Fallback: ADB screencap (whole device screen — needs Edge foregrounded).
    // With another app in front it would capture that app and return it as the
    // page, so refuse instead. `final` tells the /tool handler not to forward
    // to the extension, which cannot capture on Android and would only time out.
    // When Edge is not in front, bring it forward (am start from adb is not
    // subject to background-activity-launch limits, unlike CDP's
    // Page.bringToFront), capture, then return to the previous app. A
    // non-debuggable Edge's DevTools socket can stop answering while Edge sits
    // in the background (seen on GrapheneOS, Edge 162), which is when this
    // path runs. Not while the screen is off, locked or in a call.
    let restore: ReturnType<CdpManager["readDeviceState"]> | null = null;
    try {
      const focus = runSync(adb("shell", "dumpsys", "window"), { timeoutMs: 3000 });
      const focusLine = focus.stdout.toString().split("\n").find((l) => l.includes("mCurrentFocus")) ?? "";
      if (focus.exitCode === 0 && !focusLine.includes("com.microsoft.emmx.canary")) {
        const state = this.readDeviceState();
        const blocked = !state.awake ? "the screen is off" : state.keyguard ? "the phone is locked"
          : state.inCall ? "a phone call is active" : "";
        if (blocked) {
          return {
            error: `Screenshot not available: CDP capture failed and Edge is not the foreground app (${blocked}, so it was not brought forward)`,
            final: true,
          };
        }
        runSync(adb("shell", "am", "start", "-n", "com.microsoft.emmx.canary/com.microsoft.ruby.Main"), { timeoutMs: 5000 });
        await new Promise((r) => setTimeout(r, EDGE_ACTIVITY_SETTLE_MS));
        restore = state;
      }
    } catch { /* focus unknown — fall through to the capture */ }
    try {
      const tmpPath = "/data/data/com.termux/files/usr/tmp/cdp-screencap.png";
      // Bounded: these block the event loop, and adb can wedge while the
      // wireless-debugging port rotates.
      const cap = runSync(adb("shell", "screencap", "-p", "/sdcard/cdp-screencap.png"), { timeoutMs: 10_000 });
      if (cap.exitCode === 0) {
        const pull = runSync(adb("pull", "/sdcard/cdp-screencap.png", tmpPath), { timeoutMs: 10_000 });
        if (pull.exitCode === 0 && await fileExists(tmpPath)) {
          const { readFile: rf } = await import("node:fs/promises");
          const buf = await rf(tmpPath);
          log("info", `CDP: ADB screencap captured ${buf.length} bytes`);
          return { data: normalizeScreenshot(buf.toString("base64")) };
        }
      }
    } catch { /* ADB not available — continue */ }
    finally { if (restore) this.refocus(restore, "screencap screenshot"); }

    return { error: "Screenshot not available (CDP Page.captureScreenshot failed and ADB screencap failed)" };
  }

  /** Draw on an exact target; never guess the active page or downgrade to mouse. */
  async penStroke(params: Record<string, unknown>): Promise<{ samples: number; targetId: string }> {
    const points = validatePenPoints(params.points);
    const hasTarget = typeof params.targetId === "string" && params.targetId.length > 0;
    const hasTab = typeof params.tabId === "number" && Number.isSafeInteger(params.tabId) && params.tabId >= 0;
    if (hasTarget === hasTab) throw new Error("Specify exactly one targetId or tabId");
    if (!process.env.BRIDGE_ADB_SERIAL) throw new Error("Set BRIDGE_ADB_SERIAL to the intended device before using pen_stroke");
    if (!this.isAvailable()) throw new Error("CDP unavailable; pen strokes require a connected browser");
    if (this.penBusy) throw new Error("Another pen stroke is in progress; retry after it finishes");
    this.penBusy = true;
    try {
      await this.refreshTargets();
      const candidates = this.cachedTargets.filter((t) => t.type === "page" && (
        hasTarget ? t.targetId === params.targetId : t.url === this.tabUrlCache.get(params.tabId as number)
      ));
      if (candidates.length !== 1) throw new Error("Pen target missing or ambiguous; refresh tabs or supply an exact CDP targetId");
      const targetId = candidates[0].targetId;
      const sessionId = await this.attachSession(targetId);
      await sendPenPoints(points, (event) => this.sendCommand("Input.dispatchMouseEvent", event, sessionId));
      return { samples: points.length, targetId };
    } finally {
      this.penBusy = false;
    }
  }

  /** Dispatch a computer tool action via CDP Input domain */
  async dispatchComputerAction(action: string, params: Record<string, unknown>, tabId?: number): Promise<{ result?: string; error?: string }> {
    if (!this.isAvailable()) return { error: "CDP not available" };
    try {
      const targetId = await this.resolveTarget(tabId);
      if (!targetId) return { error: "No CDP target" };
      const sessionId = await this.attachSession(targetId);

      switch (action) {
        case "left_click":
        case "right_click":
        case "double_click":
        case "triple_click": {
          const [x, y] = (params.coordinate as number[]) ?? [0, 0];
          const button = action === "right_click" ? "right" : "left";
          const clickCount = action === "triple_click" ? 3 : action === "double_click" ? 2 : 1;
          // Parse modifiers
          const mods = this.parseModifiers(params.modifiers as string | undefined);
          await this.sendCommand("Input.dispatchMouseEvent", {
            type: "mousePressed", x, y, button, clickCount, ...mods,
          }, sessionId);
          await this.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseReleased", x, y, button, clickCount, ...mods,
          }, sessionId);
          return { result: `${action} at (${x}, ${y})` };
        }
        case "hover": {
          const [x, y] = (params.coordinate as number[]) ?? [0, 0];
          await this.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseMoved", x, y,
          }, sessionId);
          return { result: `hover at (${x}, ${y})` };
        }
        case "type": {
          const text = (params.text as string) ?? "";
          await this.sendCommand("Input.insertText", { text }, sessionId);
          return { result: `Typed ${text.length} characters` };
        }
        case "key": {
          const keys = ((params.text as string) ?? "").split(" ");
          const repeat = Math.min((params.repeat as number) ?? 1, 100);
          for (let r = 0; r < repeat; r++) {
            for (const key of keys) {
              await this.dispatchKey(key, sessionId);
            }
          }
          return { result: `Pressed ${keys.join(", ")}${repeat > 1 ? ` ×${repeat}` : ""}` };
        }
        case "scroll": {
          // mouseWheel event times out on Edge Android CDP, use Runtime.evaluate + scrollBy
          const dir = (params.scroll_direction as string) ?? "down";
          const amount = Math.min((params.scroll_amount as number) ?? 3, 10) * 100;
          const deltaX = dir === "left" ? -amount : dir === "right" ? amount : 0;
          const deltaY = dir === "up" ? -amount : dir === "down" ? amount : 0;
          await this.sendCommand("Runtime.evaluate", {
            expression: `window.scrollBy(${deltaX}, ${deltaY})`,
            returnByValue: true,
          }, sessionId);
          return { result: `Scrolled ${dir} by ${amount}px` };
        }
        case "left_click_drag": {
          const [sx, sy] = (params.start_coordinate as number[]) ?? [0, 0];
          const [ex, ey] = (params.coordinate as number[]) ?? [0, 0];
          await this.sendCommand("Input.dispatchMouseEvent", {
            type: "mousePressed", x: sx, y: sy, button: "left", clickCount: 1,
          }, sessionId);
          // Move in steps for smooth drag
          const steps = 10;
          for (let i = 1; i <= steps; i++) {
            const mx = sx + (ex - sx) * (i / steps);
            const my = sy + (ey - sy) * (i / steps);
            await this.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseMoved", x: mx, y: my, button: "left",
            }, sessionId);
          }
          await this.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseReleased", x: ex, y: ey, button: "left", clickCount: 1,
          }, sessionId);
          return { result: `Dragged from (${sx},${sy}) to (${ex},${ey})` };
        }
        default:
          return { error: `Unsupported CDP action: ${action}` };
      }
    } catch (err) {
      return { error: `CDP input failed: ${(err as Error).message}` };
    }
  }

  /**
   * Flattened CDP session for a target: the cached one, or a new attach.
   * Concurrent callers for the same target share a single attach, so a target
   * never gets duplicate sessions (each holds its own agents and buffers in the
   * renderer until it is detached).
   */
  private async attachSession(targetId: string): Promise<string> {
    const cached = this.sessionMap.get(targetId);
    if (cached) return cached;
    let inflight = this.attaching.get(targetId);
    if (!inflight) {
      // Don't cache a session from a connection that closed meanwhile. (A
      // reconnect inside sendCommand doesn't bump the count, so an attach made
      // over a fresh connection is still cached.)
      const closes = this.wsCloseCount;
      inflight = (this.sendCommand("Target.attachToTarget", { targetId, flatten: true }) as Promise<{ sessionId: string }>)
        .then(({ sessionId }) => {
          if (this.wsCloseCount === closes) this.sessionMap.set(targetId, sessionId);
          return sessionId;
        })
        .finally(() => this.attaching.delete(targetId));
      this.attaching.set(targetId, inflight);
    }
    return inflight;
  }

  /** Forget a session Chromium detached (tab closed, renderer swapped or crashed) */
  private forgetSession(sessionId: string, targetId?: string): void {
    if (targetId && this.sessionMap.get(targetId) === sessionId) this.sessionMap.delete(targetId);
    else for (const [t, sid] of this.sessionMap) if (sid === sessionId) this.sessionMap.delete(t);
    this.networkEnabledSessions.delete(sessionId);
    this.networkEvents.delete(sessionId);
  }

  /** Attached CDP session for an extension tab (or the active one), or null when it has no target */
  private async sessionForTab(tabId?: number): Promise<string | null> {
    const targetId = await this.resolveTarget(tabId);
    if (!targetId) return null;
    return this.attachSession(targetId);
  }

  /** Runtime.evaluate that gives up after `ms`; null means no answer in time */
  private async evaluateWithin(sessionId: string, expression: string, awaitPromise: boolean, ms: number): Promise<unknown | null> {
    const call = this.sendCommand("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId)
      .then((r) => (r as { result?: { value?: unknown } }).result?.value ?? "undefined");
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));
    return Promise.race([call, timeout]).catch(() => null);
  }

  /**
   * True when Edge has frozen the tab's page (Page Lifecycle "frozen"): it
   * still answers synchronous CDP evaluation, but its task queues are
   * suspended, so timers, MessageChannel and every extension content-script
   * request wait until the tab becomes visible. Observed on hidden tabs
   * within ~45 s to hours of Edge leaving the foreground, not on every tab;
   * neither Page.setWebLifecycleState nor the Chromium background-throttling
   * switches undo it (2026-11-27). False when the page answers, and also when
   * it does not even answer synchronously (an OS-frozen or dead renderer is a
   * different problem, handled by thawRenderers).
   */
  async pageIsFrozen(tabId?: number): Promise<boolean> {
    try {
      const sessionId = await this.sessionForTab(tabId);
      if (!sessionId) return false;
      if (await this.evaluateWithin(sessionId, "1", false, PAGE_PROBE_TIMEOUT_MS) === null) return false;
      return await this.evaluateWithin(sessionId, MESSAGE_CHANNEL_PROBE, true, PAGE_PROBE_TIMEOUT_MS) === null;
    } catch {
      return false;
    }
  }

  /** Counters for /health: how often each background layer was hit */
  private backgroundStats = {
    renderersExempted: 0,
    sweepFailures: 0,
    frozenPagesDetected: 0,
    wakes: 0,
    wakesSkipped: 0,
    lastWakeSkipReason: null as string | null,
    /** Times Edge was started again after Android killed it (restoreExtension) */
    edgeRelaunches: 0,
  };
  private lastWakeAt = 0;
  private wakeInFlight: Promise<boolean> | null = null;

  /**
   * Everything a wake decision needs, in two small adb calls: whether the
   * screen is on, whether the keyguard (lock screen) is showing, whether a
   * phone call is active, and what to bring back afterwards. `focus` is the
   * focused activity ("pkg/cls", or null for system windows such as the
   * notification shade); `taskPackage` is the package at the ROOT of the top
   * task. They differ for activities that run inside another app's task, e.g.
   * a Chrome web app (focus com.android.chrome/...SameTaskWebApkActivity,
   * root org.chromium.webapk.<id>): starting such an activity by component
   * does not bring the task back, while the root package's launcher intent
   * resumes the existing task.
   */
  private readDeviceState(): { awake: boolean; keyguard: boolean; inCall: boolean; focus: string | null; taskPackage: string | null } {
    const out = runSync(adb("shell",
      "dumpsys power | grep -m1 mWakefulness=; dumpsys window | grep -E -m2 'mCurrentFocus|isKeyguardShowing'; " +
      "dumpsys telephony.registry | grep -m1 mCallState; dumpsys activity activities | grep -m1 topResumedActivity"),
      { timeoutMs: 4000 }).stdout.toString();
    const focusLine = out.split("\n").find((l) => l.includes("mCurrentFocus")) ?? "";
    const taskId = /topResumedActivity=.*\st(\d+)\}/.exec(out)?.[1] ?? null;
    let taskPackage: string | null = null;
    if (taskId) {
      // Recent-task headers and their root intents, in order; the line after a
      // matching header that carries `intent=` holds the root component.
      const recents = runSync(adb("shell", "dumpsys activity recents | grep -E 'Recent #|^    intent='"),
        { timeoutMs: 4000 }).stdout.toString().split("\n");
      const header = recents.findIndex((l) => l.includes(` #${taskId} `));
      const intentLine = header >= 0 ? recents[header + 1] ?? "" : "";
      taskPackage = /cmp=([^/\s}]+)\//.exec(intentLine)?.[1] ?? null;
    }
    return {
      awake: /mWakefulness=Awake/.test(out),
      keyguard: /isKeyguardShowing=true/.test(out),
      inCall: /mCallState=[12]\b/.test(out),
      focus: /\s(\S+\/\S+)\}/.exec(focusLine)?.[1] ?? null,
      taskPackage,
    };
  }

  /**
   * Bring back what was in front before Edge was brought forward: relaunch the
   * top task's root package through its launcher intent (resumes the task as
   * it was), falling back to starting the focused activity by component.
   */
  /**
   * Start a package through its launcher intent, resuming its existing task
   * the way a home-screen tap does. Not `monkey -p <pkg> -c LAUNCHER 1`:
   * monkey changes the rotation lock. Returns whether `am start` succeeded.
   */
  private startViaLauncher(pkg: string): boolean {
    const resolved = runSync(adb("shell", "cmd", "package", "resolve-activity", "--brief",
      "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", pkg),
      { timeoutMs: 5000 }).stdout.toString().trim().split("\n").pop() ?? "";
    if (!/^\S+\/\S+$/.test(resolved)) return false;
    const launch = runSync(adb("shell", "am", "start", "-a", "android.intent.action.MAIN",
      "-c", "android.intent.category.LAUNCHER", "-n", resolved), { timeoutMs: 8000 });
    return launch.exitCode === 0 && !/Error/.test(launch.stdout.toString() + launch.stderr.toString());
  }

  private refocus(previous: { focus: string | null; taskPackage: string | null }, why: string): void {
    const edge = EDGE_PACKAGE;
    if (previous.taskPackage && previous.taskPackage !== edge && this.startViaLauncher(previous.taskPackage)) {
      log("info", `CDP: ${why}; resumed task of ${previous.taskPackage}`);
      return;
    }
    if (!previous.focus || previous.focus.startsWith(`${edge}/`)) return;
    runSync(adb("shell", "am", "start", "-n", previous.focus), { timeoutMs: 5000 });
    log("info", `CDP: ${why}; refocused ${previous.focus}`);
  }

  /**
   * Wake a frozen tab: Page.bringToFront makes it visible (Chromium resumes
   * it), which also brings the Edge app to the foreground, so afterwards the
   * previously focused activity is started again. Refuses (returns a reason)
   * when the screen is off, the lock screen is up or a call is active: the
   * restore could not return there, and taking over the screen mid-call is
   * worse than a failed tool. Concurrent requests share one wake, and wakes
   * are at least WAKE_MIN_INTERVAL_MS apart.
   */
  async wakeFrozenTab(tabId?: number): Promise<{ ok: boolean; reason?: string }> {
    if (this.wakeInFlight) return { ok: await this.wakeInFlight, reason: "shared wake" };
    if (Date.now() - this.lastWakeAt < WAKE_MIN_INTERVAL_MS) return this.skipWake("another wake ran under 5 s ago");
    const state = this.readDeviceState();
    if (!state.awake) return this.skipWake("the screen is off");
    if (state.keyguard) return this.skipWake("the phone is locked");
    if (state.inCall) return this.skipWake("a phone call is active");
    const sessionId = await this.sessionForTab(tabId);
    if (!sessionId) return this.skipWake("the tab has no CDP target");
    this.lastWakeAt = Date.now();
    this.wakeInFlight = (async () => {
      try {
        await this.sendCommand("Page.bringToFront", {}, sessionId);
        for (let i = 0; i < 6; i++) {
          if (await this.evaluateWithin(sessionId, MESSAGE_CHANNEL_PROBE, true, 500) !== null) return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        this.refocus(state, `woke frozen tab ${tabId ?? "active"}`);
      }
    })();
    try {
      const ok = await this.wakeInFlight;
      if (ok) this.backgroundStats.wakes++;
      return ok ? { ok } : { ok, reason: "the page did not resume after bringToFront" };
    } finally {
      this.wakeInFlight = null;
    }
  }

  private skipWake(reason: string): { ok: false; reason: string } {
    this.backgroundStats.wakesSkipped++;
    this.backgroundStats.lastWakeSkipReason = reason;
    return { ok: false, reason };
  }

  private relaunchInFlight: Promise<{ ok: boolean; reason?: string }> | null = null;
  private lastRelaunchAt = 0;

  /**
   * Get the extension connected again when a tool request arrives without one.
   *
   * Once Edge leaves the foreground its browser process drops to cached
   * priority (oom_score_adj 900-910 within ~40 s, measured 2026-12-03), so
   * under memory pressure (a Gradle daemon, long-running Claude sessions) the
   * low-memory killer takes the whole app: the extension's WebSocket and the
   * DevTools socket go with it, and every tool failed with "No extension
   * connected" until someone started Edge by hand. Shell uid cannot lower
   * Edge's oom_score_adj, so this recovers instead:
   * - Edge still running: the extension is only between reconnect attempts
   *   (its backoff caps at 30 s); wait up to EXTENSION_RECONNECT_WAIT_MS, then
   *   treat it like the next case (its browser may never have been shown).
   * - Edge not running: start it through its launcher intent (which brings it
   *   on screen), bring back the previous app once its process is up, then
   *   wait for the extension to connect with Edge in the background.
   *   Same safety rules as a wake: never with the screen off, the lock screen
   *   up or a call active, and at most one relaunch per EDGE_RELAUNCH_MIN_INTERVAL_MS.
   * Concurrent requests share one attempt. `isConnected` reports the
   * extension WebSocket state, which lives outside this class.
   */
  restoreExtension(isConnected: () => boolean): Promise<{ ok: boolean; reason?: string }> {
    if (isConnected()) return Promise.resolve({ ok: true });
    if (this.relaunchInFlight) return this.relaunchInFlight;
    this.relaunchInFlight = (async () => {
      try {
        const waitConnected = async (ms: number): Promise<boolean> => {
          const deadline = Date.now() + ms;
          while (Date.now() < deadline) {
            if (isConnected()) return true;
            await new Promise((r) => setTimeout(r, 250));
          }
          return isConnected();
        };
        // Desktop installs (no Termux adb) cannot start Edge; keep the plain 503.
        if (!(await fileExists(ADB_PATH))) return { ok: false, reason: "Edge is not connected and adb is unavailable" };
        const running = !isNaN(this.getEdgePid());
        // Running Edge: usually the extension is only between reconnect attempts.
        if (running && await waitConnected(EXTENSION_RECONNECT_WAIT_MS)) return { ok: true };
        // Still not connected: either Edge is gone, or its process exists but the
        // browser never finished starting (Android started it in the background,
        // or it restarted while the screen was off — Chromium defers DevTools and
        // extensions until its activity is first shown). Both need Edge on screen.
        const what = running
          ? `Edge is running but the extension did not reconnect within ${EXTENSION_RECONNECT_WAIT_MS / 1000} s`
          : "Edge is not running";
        if (!RELAUNCH_EDGE) return { ok: false, reason: `${what} and relaunching is disabled (BRIDGE_RELAUNCH_EDGE=0)` };
        if (Date.now() - this.lastRelaunchAt < EDGE_RELAUNCH_MIN_INTERVAL_MS) {
          return { ok: false, reason: `${what}; Edge was already brought forward under 30 s ago` };
        }
        const state = this.readDeviceState();
        if (!state.awake) return { ok: false, reason: `${what}, and the screen is off, so Edge was not brought forward` };
        if (state.keyguard) return { ok: false, reason: `${what}, and the phone is locked, so Edge was not brought forward` };
        if (state.inCall) return { ok: false, reason: `${what}, and a call is active, so Edge was not brought forward` };
        this.lastRelaunchAt = Date.now();
        log("info", running
          ? "Extension: Edge is running without the extension; showing it briefly so the browser finishes starting"
          : "Extension: Edge is not running (killed in the background?); relaunching it");
        if (!this.startViaLauncher(EDGE_PACKAGE)) {
          return { ok: false, reason: `${what}, and starting Edge through its launcher intent failed` };
        }
        // Hand the screen back as soon as the browser process exists: the
        // extension finishes loading with Edge in the background, so the user
        // sees Edge for ~2 s instead of the whole cold start.
        const started = Date.now();
        while (Date.now() - started < EDGE_PROCESS_START_WAIT_MS && isNaN(this.getEdgePid())) {
          await new Promise((r) => setTimeout(r, 300));
        }
        await new Promise((r) => setTimeout(r, EDGE_ACTIVITY_SETTLE_MS));
        this.refocus(state, running ? "showed Edge for a tool request" : "relaunched Edge for a tool request");
        const connected = await waitConnected(EDGE_RELAUNCH_WAIT_MS);
        if (!connected) return { ok: false, reason: `Edge was brought forward but the extension did not connect within ${EDGE_RELAUNCH_WAIT_MS / 1000} s` };
        this.backgroundStats.edgeRelaunches++;
        // Reattach CDP now instead of at the next periodic PID check.
        void this.recheckPid();
        return { ok: true };
      } finally {
        this.relaunchInFlight = null;
      }
    })();
    return this.relaunchInFlight;
  }

  /**
   * Make sure a tab can run page work before a tool touches it: thaw Edge's
   * renderers (Android freezer), then, if Edge has frozen the page itself,
   * wake it (unless disabled or unsafe). `ok: false` carries why; callers that
   * only need synchronous CDP may proceed anyway.
   */
  async ensurePageAwake(tabId?: number): Promise<{ ok: boolean; frozen: boolean; reason?: string }> {
    await this.thawRenderers();
    if (!(await this.pageIsFrozen(tabId))) return { ok: true, frozen: false };
    this.backgroundStats.frozenPagesDetected++;
    if (!WAKE_FROZEN_TABS) return { ok: false, frozen: true, reason: "waking is disabled (BRIDGE_WAKE_FROZEN_TABS=0)" };
    const woke = await this.wakeFrozenTab(tabId);
    return { ok: woke.ok, frozen: true, reason: woke.reason };
  }

  /**
   * A note to append to an input result when the tab is hidden (Edge is not
   * the foreground app). The input itself is delivered, but the page's timers
   * run about once a minute and requestAnimationFrame / MessageChannel tasks
   * stall, so handlers that continue through them (e.g. React's scheduler)
   * may not have updated the page yet. Returns "" for a visible tab or when
   * the check does not answer within 1.5 s.
   */
  async hiddenTabNote(tabId?: number): Promise<string> {
    try {
      const targetId = await this.resolveTarget(tabId);
      const sessionId = targetId ? this.sessionMap.get(targetId) : undefined;
      if (!sessionId) return "";
      const check = this.sendCommand("Runtime.evaluate", {
        expression: "document.visibilityState", returnByValue: true,
      }, sessionId) as Promise<{ result?: { value?: unknown } }>;
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500));
      const r = await Promise.race([check, timeout]);
      if (r?.result?.value !== "hidden") return "";
      return " (tab hidden: Edge is not the foreground app, so page timers run about once a minute and animation frames do not run; the page may not have reacted yet, re-read it before relying on the result)";
    } catch {
      return "";
    }
  }

  /** Parse modifier string like "ctrl+shift" into CDP modifier flags */
  private parseModifiers(mods?: string): { modifiers?: number } {
    if (!mods) return {};
    let flags = 0;
    for (const m of mods.toLowerCase().split("+")) {
      if (m === "alt") flags |= 1;
      else if (m === "ctrl" || m === "control") flags |= 2;
      else if (m === "meta" || m === "cmd" || m === "win" || m === "windows") flags |= 4;
      else if (m === "shift") flags |= 8;
    }
    return flags ? { modifiers: flags } : {};
  }

  /** Dispatch a single key press via CDP Input.dispatchKeyEvent */
  private async dispatchKey(key: string, sessionId: string): Promise<void> {
    // Map common key names to CDP key identifiers
    const keyMap: Record<string, { key: string; code: string; keyCode?: number; text?: string }> = {
      enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
      tab: { key: "Tab", code: "Tab", keyCode: 9 },
      escape: { key: "Escape", code: "Escape", keyCode: 27 },
      backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
      delete: { key: "Delete", code: "Delete", keyCode: 46 },
      arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
      arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
      arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
      arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
      home: { key: "Home", code: "Home", keyCode: 36 },
      end: { key: "End", code: "End", keyCode: 35 },
      pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
      pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
      space: { key: " ", code: "Space", keyCode: 32, text: " " },
    };

    // Handle modifier combos like "ctrl+a"
    if (key.includes("+")) {
      const parts = key.split("+");
      const mainKey = parts.pop()!;
      let modifiers = 0;
      for (const p of parts) {
        const m = p.toLowerCase();
        if (m === "ctrl" || m === "control") modifiers |= 2;
        else if (m === "shift") modifiers |= 8;
        else if (m === "alt") modifiers |= 1;
        else if (m === "meta" || m === "cmd") modifiers |= 4;
      }
      const mapped = keyMap[mainKey.toLowerCase()] ?? { key: mainKey, code: `Key${mainKey.toUpperCase()}`, keyCode: mainKey.charCodeAt(0) };
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "keyDown", ...mapped, modifiers,
      }, sessionId);
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "keyUp", ...mapped, modifiers,
      }, sessionId);
      return;
    }

    const mapped = keyMap[key.toLowerCase()];
    if (mapped) {
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "keyDown", ...mapped,
      }, sessionId);
      if (mapped.text) {
        await this.sendCommand("Input.dispatchKeyEvent", {
          type: "char", text: mapped.text, key: mapped.key, code: mapped.code,
        }, sessionId);
      }
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "keyUp", ...mapped,
      }, sessionId);
    } else if (key.length === 1) {
      // Single character
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "keyDown", key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0),
      }, sessionId);
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "char", text: key, key,
      }, sessionId);
      await this.sendCommand("Input.dispatchKeyEvent", {
        type: "keyUp", key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0),
      }, sessionId);
    }
  }

  /** Check if CDP is connected and ready */
  isAvailable(): boolean {
    return this.state === "connected" && this.ws?.readyState === WebSocket.OPEN;
  }

  /** Renderers already given a sticky unfreeze (it lasts their lifetime),
   *  keyed "pid:starttime" so a reused pid is never mistaken for a handled one */
  private thawedRenderers = new Set<string>();
  private lastThawSweep = 0;
  private thawInFlight: Promise<void> | null = null;

  /**
   * Exempt Edge's processes from Android's cached-apps freezer: the tab
   * renderers, and since 1.8.1 the main and privileged processes, which
   * Android also froze with the screen off (extension and DevTools went silent).
   *
   * When the Edge app is not in the foreground, Chromium drops its renderer
   * processes to cached priority and Android freezes them at the cgroup level
   * (cgroup.freeze=1) after ~40-60 s. A frozen renderer answers nothing: every
   * CDP Runtime/Input command and every extension content-script call for its
   * tabs waits until the 15 s / 30 s timeouts. `Page.setWebLifecycleState`
   * cannot reach it, and `Page.bringToFront` only works by foregrounding the
   * Edge app. `cmd activity unfreeze --sticky` (shell uid, via adb) thaws a
   * process and keeps it thawed for its lifetime, so each renderer needs it
   * once; later sweeps only pick up renderers spawned since.
   *
   * Callers do not need to await this: a command queued to a frozen renderer
   * runs as soon as the sweep thaws it (a healthy sweep takes ~70-200 ms).
   * Hidden-tab throttling still applies to a thawed tab: timers are batched to
   * about once a minute, and requestAnimationFrame / MessageChannel tasks did
   * not run within 8 s in measurements.
   */
  thawRenderers(): Promise<void> {
    if (this.thawInFlight) return this.thawInFlight;
    if (Date.now() - this.lastThawSweep < RENDERER_THAW_INTERVAL_MS) return Promise.resolve();
    this.lastThawSweep = Date.now();
    const skip = [...this.thawedRenderers].join(" ");
    // Prints "live P:T" for every renderer (pid P, start time T in clock ticks
    // from /proc/P/stat field 22) and "thawed P:T" for each newly made
    // sticky-unfrozen. One shell, so a sweep is a single adb call.
    const script =
      `for p in $(ps -A -o PID,NAME | awk '$2 ~ /^${EDGE_RENDERER_PREFIX.replace(/\./g, "\\.")}/ {print $1}'); do ` +
      `k="$p:$(cut -d' ' -f22 /proc/$p/stat 2>/dev/null)"; echo "live $k"; ` +
      `case " ${skip} " in *" $k "*) continue;; esac; ` +
      `cmd activity unfreeze --sticky "$p" >/dev/null 2>&1 && echo "thawed $k"; done; echo "sweep-done"`;
    this.thawInFlight = (async () => {
      try {
        const proc = spawnProcess(adb("shell", script));
        const timer = setTimeout(() => proc.kill(9), RENDERER_THAW_TIMEOUT_MS);
        const out = proc.stdout ? await new Response(proc.stdout).text() : "";
        const exitCode = await proc.exited;
        clearTimeout(timer);
        // Without the end marker the sweep was killed or adb failed part-way.
        if (exitCode !== 0 || !out.includes("sweep-done")) {
          throw new Error(`adb shell exited ${exitCode}${out.includes("sweep-done") ? "" : ", sweep incomplete"}`);
        }
        const live = new Set<string>();
        const newlyThawed: string[] = [];
        for (const line of out.split("\n")) {
          const [kind, key] = line.trim().split(" ");
          if (!key || !/^\d+:\d+$/.test(key)) continue;
          if (kind === "live") live.add(key);
          else if (kind === "thawed") newlyThawed.push(key);
        }
        // Forget renderers that have exited so the set cannot grow without bound.
        for (const key of this.thawedRenderers) if (!live.has(key)) this.thawedRenderers.delete(key);
        for (const key of newlyThawed) this.thawedRenderers.add(key);
        this.backgroundStats.renderersExempted += newlyThawed.length;
        if (newlyThawed.length) {
          log("info", `CDP: exempted Edge renderer(s) ${newlyThawed.map((k) => k.split(":")[0]).join(", ")} from the Android freezer`);
        }
      } catch (err) {
        // Let the next tool request retry at once instead of waiting out the interval.
        this.lastThawSweep = 0;
        this.backgroundStats.sweepFailures++;
        log("warn", `CDP: renderer freezer sweep failed — ${(err as Error).message}; frozen tabs will time out until a sweep succeeds`);
      } finally {
        this.thawInFlight = null;
      }
    })();
    return this.thawInFlight;
  }

  /** Get status info for /health endpoint */
  getStatus(): {
    state: string; edgePid: number | null; port: number; targets: number; deviceSerial: string | null; penBusy: boolean;
    background: CdpManager["backgroundStats"] & { wakeFrozenTabs: boolean; renderersTracked: number };
  } {
    return {
      background: { ...this.backgroundStats, wakeFrozenTabs: WAKE_FROZEN_TABS, renderersTracked: this.thawedRenderers.size },
      state: this.state,
      edgePid: this.edgePid,
      port: CDP_PORT,
      deviceSerial: process.env.BRIDGE_ADB_SERIAL ?? null,
      penBusy: this.penBusy,
      targets: this.cachedTargets.filter((t) => t.type === "page").length,
    };
  }

  /**
   * Send Memory.simulatePressureNotification to all page renderers to force GC
   * and release cached resources. Called after tab close or on demand via /memory-pressure.
   * Uses "moderate" level to trigger GC without killing renderers.
   */
  async simulateMemoryPressure(): Promise<{ targeted: number; errors: number }> {
    if (!this.isAvailable()) return { targeted: 0, errors: 0 };
    await this.refreshTargets();
    const pages = this.cachedTargets.filter((t) => t.type === "page");
    let targeted = 0;
    let errors = 0;
    for (const page of pages) {
      try {
        // Attach if not already attached
        const sessionId = await this.attachSession(page.targetId);
        await this.sendCommand("Memory.simulatePressureNotification", {
          level: "moderate",
        }, sessionId);
        targeted++;
      } catch (err) {
        log("debug", `CDP: memory pressure failed for ${page.url} — ${(err as Error).message}`);
        errors++;
      }
    }
    if (targeted > 0) {
      log("info", `CDP: sent memory pressure to ${targeted} page renderer(s)`);
    }
    return { targeted, errors };
  }

  /** Schedule exponential backoff reconnect: 2s, 4s, 8s, 16s, max 30s */
  private scheduleExpBackoff(): void {
    if (this.backoffTimer) return; // already scheduled
    if (this.reconnectBackoffAttempts >= CDP_MAX_BACKOFF_ATTEMPTS) {
      log("info", `CDP: backoff exhausted (${CDP_MAX_BACKOFF_ATTEMPTS} attempts), falling back to PID timer`);
      this.reconnectBackoffAttempts = 0;
      this.startReconnectTimer();
      return;
    }
    const delay = Math.min(2000 * Math.pow(2, this.reconnectBackoffAttempts), 30_000);
    this.reconnectBackoffAttempts++;
    log("debug", `CDP: backoff reconnect in ${delay}ms (attempt ${this.reconnectBackoffAttempts}/${CDP_MAX_BACKOFF_ATTEMPTS})`);
    this.backoffTimer = setTimeout(async () => {
      this.backoffTimer = null;
      const ok = await this.connect();
      if (!ok && this.state === "disconnected") {
        // connect() failed — schedule next attempt
        this.scheduleExpBackoff();
      }
    }, delay);
  }

  /** Cancel pending backoff timer */
  private cancelBackoff(): void {
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  /** Check if an ADB forward for our CDP port already exists */
  private checkExistingForward(): boolean {
    try {
      const result = runSync(adb("forward", "--list"), { timeoutMs: 3000 });
      const lines = result.stdout.toString().trim().split("\n");
      return lines.some((line: string) => {
        const [serial, local] = line.trim().split(/\s+/);
        return serial === getAdbSerial() && local === `tcp:${CDP_PORT}`;
      });
    } catch {
      return false;
    }
  }

  /**
   * Get Edge PID — tries local `pidof` first (works on-device without ADB),
   * falls back to `adb shell pidof` if local fails.
   * Returns NaN if Edge is not running or both methods fail.
   */
  private getEdgePid(): number {
    // A pinned remote device must not inherit the host phone's Edge PID.
    if (!process.env.BRIDGE_ADB_SERIAL) try {
      const local = runSync(["pidof", "com.microsoft.emmx.canary"]);
      const pid = parseInt(local.stdout.toString().trim().split(/\s+/)[0], 10);
      if (!isNaN(pid)) return pid;
    } catch { /* local pidof not available or failed */ }

    // Fall back to ADB
    try {
      const remote = runSync(adb("shell", "pidof", "com.microsoft.emmx.canary"), { timeoutMs: 3000 });
      const pid = parseInt(remote.stdout.toString().trim().split(/\s+/)[0], 10);
      if (!isNaN(pid)) return pid;
    } catch { /* ADB not available */ }

    return NaN;
  }

  /** Re-check Edge PID — reconnect if changed, or attempt connect if disconnected */
  private async recheckPid(): Promise<void> {
    const newPid = this.getEdgePid();

    if (isNaN(newPid)) {
      // Edge not running
      if (this.state === "connected") {
        log("info", "CDP: Edge no longer running, disconnecting");
        this.cleanup();
      }
      return;
    }

    if (this.state === "disconnected") {
      // CDP disconnected but Edge is running — attempt reconnect
      log("info", `CDP: Edge running (PID ${newPid}), attempting reconnect`);
      await this.connect();
      return;
    }

    if (newPid !== this.edgePid && this.state === "connected") {
      log("info", `CDP: Edge PID changed ${this.edgePid} → ${newPid}, reconnecting`);
      this.cleanup();
      await this.connect();
    }
  }

  /** Start periodic reconnect timer (runs when disconnected) */
  startReconnectTimer(): void {
    if (this.reconnectTimer) return; // already running
    // The PID check timer (left running after a dropped connection) already
    // calls recheckPid on the same interval; a second timer doubled every
    // reconnect attempt.
    if (this.pidCheckTimer) return;
    this.reconnectTimer = setInterval(() => this.recheckPid(), CDP_PID_CHECK_INTERVAL_MS);
    log("debug", `CDP: reconnect timer started (every ${CDP_PID_CHECK_INTERVAL_MS / 1000}s)`);
  }

  /** Stop the reconnect timer (called when connection succeeds) */
  private stopReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Stop reconnect timer and cancel backoff for final shutdown */
  stopReconnectForShutdown(): void {
    this.stopReconnectTimer();
    this.cancelBackoff();
  }

  /** Clean up CDP connection and ADB forward, restart reconnect timer */
  cleanup(): void {
    this.cancelBackoff();
    if (this.pidCheckTimer) {
      clearInterval(this.pidCheckTimer);
      this.pidCheckTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.state = "disconnected";
    this.sessionMap.clear();
    this.tabTargetMap.clear();
    this.networkEnabledSessions.clear();
    this.networkEvents.clear();
    this.attaching.clear();
    this.wsCloseCount++;
    this.pending.forEach((p) => {
      clearTimeout(p.timer);
      p.reject(new Error("CDP cleanup"));
    });
    this.pending.clear();

    // Remove ADB forward
    runSync(adb("forward", "--remove", `tcp:${CDP_PORT}`));
    log("info", "CDP: cleaned up");

    // Restart reconnect timer so CDP can self-heal after Edge restart or ADB reconnect
    this.startReconnectTimer();
  }
}

/** Singleton CDP manager — lazy-connects on first use */
const cdpManager = new CdpManager();

// --- Image Processing: PNG decode/encode, GIF encode -------------------------

/** CRC32 lookup table for PNG chunk checksums */
const crc32Table = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  crc32Table[i] = c;
}
function crc32(data: Uint8Array): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) crc = crc32Table[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/** Paeth predictor for PNG filter reconstruction */
function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a base64 PNG data URL to raw RGBA pixels */
function decodePNG(dataUrl: string): { width: number; height: number; rgba: Uint8Array } {
  const b64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
  const buf = Buffer.from(b64, "base64");

  let offset = 8; // skip PNG signature
  let width = 0, height = 0, colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]; // 2=RGB, 6=RGBA
    } else if (type === "IDAT") {
      idatChunks.push(Buffer.from(data));
    } else if (type === "IEND") break;
    offset += 12 + length; // 4 length + 4 type + data + 4 CRC
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = colorType === 6 ? 4 : 3; // RGBA or RGB
  const rowBytes = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(rowBytes);
  const curRow = new Uint8Array(rowBytes);

  let rawIdx = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[rawIdx++];
    for (let x = 0; x < rowBytes; x++) {
      const rawByte = raw[rawIdx++];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      switch (filterType) {
        case 0: curRow[x] = rawByte; break;
        case 1: curRow[x] = (rawByte + a) & 0xFF; break;
        case 2: curRow[x] = (rawByte + b) & 0xFF; break;
        case 3: curRow[x] = (rawByte + ((a + b) >> 1)) & 0xFF; break;
        case 4: curRow[x] = (rawByte + paethPredictor(a, b, c)) & 0xFF; break;
      }
    }
    // Convert scanline to RGBA
    for (let x = 0; x < width; x++) {
      const di = (y * width + x) * 4;
      if (bpp === 4) {
        rgba[di] = curRow[x * 4]; rgba[di + 1] = curRow[x * 4 + 1];
        rgba[di + 2] = curRow[x * 4 + 2]; rgba[di + 3] = curRow[x * 4 + 3];
      } else {
        rgba[di] = curRow[x * 3]; rgba[di + 1] = curRow[x * 3 + 1];
        rgba[di + 2] = curRow[x * 3 + 2]; rgba[di + 3] = 255;
      }
    }
    prevRow.set(curRow);
  }
  return { width, height, rgba };
}

/** Encode RGBA pixels to a PNG buffer (filter type 0 = None, for simplicity) */
function encodePNG(rgba: Uint8Array, width: number, height: number): Buffer {
  // Build filtered scanlines: filter byte 0 + raw RGBA per row
  const rowLen = width * 4;
  const filtered = Buffer.alloc(height * (1 + rowLen));
  for (let y = 0; y < height; y++) {
    filtered[y * (1 + rowLen)] = 0; // filter type None
    filtered.set(rgba.subarray(y * rowLen, (y + 1) * rowLen), y * (1 + rowLen) + 1);
  }
  const compressed = deflateSync(filtered);

  // Helper: write a PNG chunk (type + data + CRC)
  function writeChunk(type: string, data: Buffer): Buffer {
    const chunk = Buffer.alloc(12 + data.length);
    chunk.writeUInt32BE(data.length, 0);
    chunk.write(type, 4, "ascii");
    data.copy(chunk, 8);
    const crcBuf = Buffer.alloc(4 + data.length);
    crcBuf.write(type, 0, "ascii");
    data.copy(crcBuf, 4);
    chunk.writeUInt32BE(crc32(crcBuf), 8 + data.length);
    return chunk;
  }

  // IHDR
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA

  // IDAT
  const idat = writeChunk("IDAT", compressed);
  const iend = writeChunk("IEND", Buffer.alloc(0));

  // Assemble: signature + IHDR + IDAT + IEND
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, writeChunk("IHDR", ihdr), idat, iend]);
}

/** Keep screenshots below 2000px on either axis and below 4MB. */
function normalizeScreenshot(data: string): string {
  let png: Buffer = Buffer.from(data, "base64");
  let width = png.readUInt32BE(16);
  let height = png.readUInt32BE(20);
  if (width < 2000 && height < 2000 && png.length < 4_000_000) return data;
  let decoded = decodePNG(data);
  do {
    const factor = Math.min(0.9, 1999 / width, 1999 / height);
    decoded = scalePixels(decoded.rgba, width, height, Math.max(1, Math.floor(width * factor)));
    width = decoded.width;
    height = decoded.height;
    png = encodePNG(decoded.rgba, width, height);
  } while ((width >= 2000 || height >= 2000 || png.length >= 4_000_000) && width > 1 && height > 1);
  if (png.length >= 4_000_000 || width >= 2000 || height >= 2000) throw new Error("Screenshot exceeds output limits");
  return png.toString("base64");
}

/** Scale RGBA pixels down by nearest-neighbor */
function scalePixels(rgba: Uint8Array, srcW: number, srcH: number, maxW: number): { rgba: Uint8Array; width: number; height: number } {
  if (srcW <= maxW) return { rgba, width: srcW, height: srcH };
  const scale = maxW / srcW;
  const dstW = Math.round(srcW * scale);
  const dstH = Math.round(srcH * scale);
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const srcY = Math.min(srcH - 1, Math.floor(y / scale));
    for (let x = 0; x < dstW; x++) {
      const srcX = Math.min(srcW - 1, Math.floor(x / scale));
      const si = (srcY * srcW + srcX) * 4, di = (y * dstW + x) * 4;
      out[di] = rgba[si]; out[di + 1] = rgba[si + 1]; out[di + 2] = rgba[si + 2]; out[di + 3] = rgba[si + 3];
    }
  }
  return { rgba: out, width: dstW, height: dstH };
}

/** Crop RGBA pixels to a sub-rectangle */
function cropPixels(rgba: Uint8Array, srcW: number, _srcH: number, cx: number, cy: number, cw: number, ch: number): Uint8Array {
  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcOff = ((cy + y) * srcW + cx) * 4;
    const dstOff = y * cw * 4;
    out.set(rgba.subarray(srcOff, srcOff + cw * 4), dstOff);
  }
  return out;
}

/** Quantize RGBA pixels to 256-color palette (uniform 6×6×6 cube = 216 entries) */
function quantizeColors(rgba: Uint8Array, width: number, height: number): { indexed: Uint8Array; palette: Uint8Array } {
  const palette = new Uint8Array(256 * 3);
  let pi = 0;
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 6; g++)
      for (let b = 0; b < 6; b++) {
        palette[pi * 3] = Math.round(r * 255 / 5);
        palette[pi * 3 + 1] = Math.round(g * 255 / 5);
        palette[pi * 3 + 2] = Math.round(b * 255 / 5);
        pi++;
      }
  // Fill remaining 40 entries with black
  while (pi < 256) { palette[pi * 3] = palette[pi * 3 + 1] = palette[pi * 3 + 2] = 0; pi++; }

  const total = width * height;
  const indexed = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const ri = Math.min(5, Math.round(rgba[i * 4] * 5 / 255));
    const gi = Math.min(5, Math.round(rgba[i * 4 + 1] * 5 / 255));
    const bi = Math.min(5, Math.round(rgba[i * 4 + 2] * 5 / 255));
    indexed[i] = ri * 36 + gi * 6 + bi;
  }
  return { indexed, palette };
}

/** LZW encode for GIF — returns min code size byte + sub-blocks + terminator */
function lzwEncode(indexed: Uint8Array, minCodeSize: number): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const maxTableSize = 4096;

  // Trie node for fast code table lookup
  interface TrieNode { children: Map<number, TrieNode>; code: number; }
  function newRoots(): TrieNode[] {
    const roots: TrieNode[] = [];
    for (let i = 0; i < clearCode; i++) roots[i] = { children: new Map(), code: i };
    return roots;
  }

  const output: number[] = [minCodeSize]; // first byte = min code size
  let curByte = 0, curBit = 0;
  const subBlock: number[] = [];

  function writeBits(code: number, codeSize: number): void {
    curByte |= (code << curBit);
    curBit += codeSize;
    while (curBit >= 8) {
      subBlock.push(curByte & 0xFF);
      curByte >>>= 8;
      curBit -= 8;
      if (subBlock.length === 255) {
        output.push(255, ...subBlock);
        subBlock.length = 0;
      }
    }
  }
  function flush(): void {
    if (curBit > 0) { subBlock.push(curByte & 0xFF); curByte = 0; curBit = 0; }
    if (subBlock.length > 0) { output.push(subBlock.length, ...subBlock); subBlock.length = 0; }
  }

  let roots = newRoots();
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;

  writeBits(clearCode, codeSize);
  if (indexed.length === 0) { writeBits(eoiCode, codeSize); flush(); output.push(0); return new Uint8Array(output); }

  let node = roots[indexed[0]];
  for (let i = 1; i < indexed.length; i++) {
    const pixel = indexed[i];
    const child = node.children.get(pixel);
    if (child) { node = child; continue; }

    // Output code for current sequence
    writeBits(node.code, codeSize);

    // Add new entry
    if (nextCode < maxTableSize) {
      node.children.set(pixel, { children: new Map(), code: nextCode++ });
      if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
    } else {
      // Table full — reset
      writeBits(clearCode, codeSize);
      roots = newRoots();
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
    }
    node = roots[pixel];
  }

  writeBits(node.code, codeSize);
  writeBits(eoiCode, codeSize);
  flush();
  output.push(0); // block terminator
  return new Uint8Array(output);
}

/** Encode multiple RGBA frames as animated GIF89a */
function encodeGIF(
  frames: Array<{ rgba: Uint8Array; width: number; height: number }>,
  delayMs: number,
): Uint8Array {
  if (frames.length === 0) return new Uint8Array(0);
  const { width, height } = frames[0];
  const delay = Math.max(2, Math.round(delayMs / 10)); // centiseconds, min 20ms

  // Use palette from first frame (global color table)
  const { palette } = quantizeColors(frames[0].rgba, width, height);

  const chunks: Uint8Array[] = [];

  // GIF89a header
  chunks.push(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]));

  // Logical Screen Descriptor
  const lsd = new Uint8Array(7);
  lsd[0] = width & 0xFF; lsd[1] = (width >> 8) & 0xFF;
  lsd[2] = height & 0xFF; lsd[3] = (height >> 8) & 0xFF;
  lsd[4] = 0xF7; // GCT: 256 entries, 8-bit color
  chunks.push(lsd);

  // Global Color Table (256 × 3 = 768 bytes)
  chunks.push(palette);

  // NETSCAPE2.0 looping extension
  chunks.push(new Uint8Array([
    0x21, 0xFF, 0x0B,
    0x4E, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2E, 0x30, // "NETSCAPE2.0"
    0x03, 0x01, 0x00, 0x00, // loop forever
    0x00, // block terminator
  ]));

  for (const frame of frames) {
    const { indexed } = quantizeColors(frame.rgba, width, height);

    // Graphic Control Extension (delay between frames)
    chunks.push(new Uint8Array([
      0x21, 0xF9, 0x04, 0x00,
      delay & 0xFF, (delay >> 8) & 0xFF,
      0x00, 0x00,
    ]));

    // Image Descriptor
    const desc = new Uint8Array(10);
    desc[0] = 0x2C; // separator
    desc[5] = width & 0xFF; desc[6] = (width >> 8) & 0xFF;
    desc[7] = height & 0xFF; desc[8] = (height >> 8) & 0xFF;
    chunks.push(desc);

    // LZW compressed pixel data
    chunks.push(lzwEncode(indexed, 8));
  }

  chunks.push(new Uint8Array([0x3B])); // trailer

  let total = 0;
  for (const c of chunks) total += c.length;
  const result = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { result.set(c, off); off += c.length; }
  return result;
}

// --- HTTP Tool Execution (MCP bypass) ----------------------------------------

/**
 * Parallel HTTP /tool dispatch. Requests to different tabs run concurrently;
 * requests to the same tab serialize (prevents focus/DOM conflicts).
 *
 * Each request gets a unique `requestId` — the extension echoes it back in the
 * tool_response so we can match responses to the correct HTTP caller.
 */
let toolRequestCounter = 0;

/** Pending HTTP /tool requests keyed by requestId */
const pendingToolMap = new Map<string, {
  resolve: (result: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
  tabId: number;
}>();

/** Per-tab serialization queue — requests for busy tabs wait here */
const busyTabs = new Map<number, Array<{
  requestJson: string;
  resolve: (result: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
  requestId: string;
  tabId: number;
}>>();

/** Tool call timeout for HTTP /tool endpoint (ms) */
const HTTP_TOOL_TIMEOUT_MS = 30_000;

/** Last tool called via HTTP /tool — exposed in /health for dashboard */
let lastToolName: string | null = null;
let lastToolTime: string | null = null;

/** Route both HTTP and native requests through the same CDP interceptors. */
function sendToolRequest(requestId: string, requestJson: string): boolean {
  if (wsClients.size === 0 && !cdpManager.isAvailable()) return false;
  handleNativeMessage(requestJson, (json) => {
    const entry = pendingToolMap.get(requestId);
    // A timed-out request must never be delivered to a different client.
    if (!entry) return true;
    pendingToolMap.delete(requestId);
    clearTimeout(entry.timeout);
    entry.resolve({ ...JSON.parse(json), requestId });
    drainTabQueue(entry.tabId);
    return true;
  });
  return true;
}

/** Reject every in-flight HTTP /tool request with the given reason. Called when
 *  the last WS client disconnects so callers don't wait the full 30s timeout. */
function rejectAllPendingTools(reason: string): void {
  for (const [requestId, entry] of pendingToolMap) {
    clearTimeout(entry.timeout);
    entry.resolve({ type: "tool_response", error: reason, requestId });
  }
  pendingToolMap.clear();
  for (const queue of busyTabs.values()) {
    for (const entry of queue) {
      clearTimeout(entry.timeout);
      entry.resolve({ type: "tool_response", error: reason, requestId: entry.requestId });
    }
  }
  busyTabs.clear();
}

/** Drain the next queued request for a tab after the current one completes */
function drainTabQueue(tabId: number): void {
  const queue = busyTabs.get(tabId);
  if (!queue || queue.length === 0) {
    busyTabs.delete(tabId);
    return;
  }
  const next = queue.shift()!;
  if (queue.length === 0) busyTabs.delete(tabId);
  pendingToolMap.set(next.requestId, {
    resolve: next.resolve,
    timeout: next.timeout,
    tabId: next.tabId,
  });
  const sent = sendToolRequest(next.requestId, next.requestJson);
  if (!sent) {
    // All clients disconnected — resolve immediately instead of waiting for timeout
    pendingToolMap.delete(next.requestId);
    clearTimeout(next.timeout);
    next.resolve({ type: "tool_response", error: "All bridge clients disconnected before dispatch" });
  }
}

// --- Child Process Management ------------------------------------------------

let nativeHost: SpawnedProcess | null = null;
let nativeHostKillTimer: ReturnType<typeof setTimeout> | null = null;
const stdoutDecoder = new NativeMessageDecoder();

// Track connected WebSocket clients
const wsClients = new Set<BridgeWebSocket>();

/** How long resolveTarget waits for the extension's tab list (ms) */
const TAB_URL_REFRESH_TIMEOUT_MS = 5_000;

/**
 * Ask the extension for its tab list so CdpManager can map tab ids to CDP
 * targets. The WS handler caches the URLs from any tabs_context_mcp response
 * before routing it here through pendingToolMap.
 */
function refreshTabUrlsFromExtension(): Promise<void> {
  if (wsClients.size === 0) return Promise.resolve();
  const requestId = `req_${++toolRequestCounter}_${Date.now()}_tabs`;
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      pendingToolMap.delete(requestId);
      resolve();
    }, TAB_URL_REFRESH_TIMEOUT_MS);
    // tabId -1: never matches a real tab, so it cannot block a tab's queue.
    pendingToolMap.set(requestId, { resolve: () => resolve(), timeout, tabId: -1 });
    const request = JSON.stringify({ type: "tool_request", method: "tabs_context_mcp", params: {}, requestId });
    for (const client of wsClients) { try { client.send(request); } catch { /* client gone */ } }
  });
}
cdpManager.setTabUrlRefresher(refreshTabUrlsFromExtension);

/** Logged once: the native host can't start without Claude Code's npm cli.js. */
let nativeHostMissingLogged = false;
/** Consecutive native-host exits; drives the restart backoff below. */
let nativeHostFailures = 0;

function spawnNativeHost(): void {
  // A native Claude Code install (ccx, the official installer) has no cli.js,
  // and node exits 1 on a missing script; restarting that every 2 s forever
  // spawned a node process per tick. Tools still work through HTTP /tool.
  if (!require("fs").existsSync(CLI_PATH)) {
    if (!nativeHostMissingLogged) {
      log("warn", `Native host disabled: ${CLI_PATH} not found (needs the npm @anthropic-ai/claude-code package); tools still work through HTTP /tool`);
      nativeHostMissingLogged = true;
    }
    return;
  }
  if (nativeHost) {
    log("warn", "Native host already running, killing first");
    nativeHost.kill();
    nativeHost = null;
  }

  log("info", `Spawning native host: ${RUNTIME_PATH} ${CLI_PATH} --chrome-native-host`);

  nativeHost = spawnProcess(
    [RUNTIME_PATH, CLI_PATH, "--chrome-native-host"],
    {
      ...process.env,
      // Ensure CFC is enabled
      CLAUDE_CODE_ENABLE_CFC: "true",
      // Termux has no USER set — os.userInfo().username may return "unknown",
      // creating a socket dir mismatch vs the MCP server. Force it.
      USER: process.env.USER || runSync(["id", "-un"]).stdout.toString().trim() || "u0_a364",
    }
  );

  // Read stdout — native messaging protocol
  const readStdout = async () => {
    if (!nativeHost?.stdout) return;
    const reader = nativeHost.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stdoutDecoder.append(Buffer.from(value));
        for (const json of stdoutDecoder.drain()) {
          handleNativeMessage(json);
        }
      }
    } catch (err) {
      log("error", "stdout read error:", err);
    }
    log("info", "Native host stdout closed");
  };

  // Read stderr for logging
  const readStderr = async () => {
    if (!nativeHost?.stderr) return;
    const reader = nativeHost.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        for (const line of text.split("\n").filter(Boolean)) {
          log("debug", `[native-host] ${line}`);
        }
      }
    } catch (err) {
      log("error", "stderr read error:", err);
    }
  };

  readStdout().catch((err) => log("error", "readStdout unhandled:", err));
  readStderr().catch((err) => log("error", "readStderr unhandled:", err));

  // Handle process exit
  const startedAt = Date.now();
  nativeHost.exited.then((code) => {
    log("warn", `Native host exited with code ${code}`);
    nativeHost = null;
    // A host that ran for a minute counts as healthy; quick exits back off
    // exponentially (2 s, 4 s, ... capped at 5 min) instead of a tight loop.
    nativeHostFailures = Date.now() - startedAt > 60_000 ? 0 : nativeHostFailures + 1;
    // Auto-restart if we still have clients
    if (wsClients.size > 0) {
      const delay = Math.min(RECONNECT_DELAY_MS * 2 ** Math.max(0, nativeHostFailures - 1), 300_000);
      log("info", `Restarting native host in ${delay}ms (${wsClients.size} clients connected)`);
      setTimeout(spawnNativeHost, delay);
    }
  });
}

/** Forward a message from the native host to all connected WS clients */
function handleNativeMessage(json: string, reply: (json: string) => boolean = sendToNativeHost): void {
  log("debug", `native→ws: ${json.slice(0, 200)}`);

  // Unwrap execute_tool: native host sends {type: "tool_request", method: "execute_tool",
  // params: {client_id, tool, args}} but the extension expects the actual tool name as
  // `method` (e.g. "tabs_context_mcp") with the tool's own args as `params`.
  let outJson = json;
  try {
    const parsed = JSON.parse(json);
    if (parsed.type === "tool_request" && parsed.method === "execute_tool" && parsed.params?.tool) {
      parsed.method = parsed.params.tool;
      parsed.params = parsed.params.args ?? {};
      outJson = JSON.stringify(parsed);
      log("debug", `Unwrapped execute_tool → ${parsed.method}`);
    }

    // Every tool ends up in an Edge renderer (CDP intercepts and extension
    // content scripts alike); make sure Android has not frozen it. Not awaited:
    // a frozen renderer runs the queued command once the sweep thaws it.
    if (parsed.type === "tool_request") void cdpManager.thawRenderers();

    // CDP intercept: handle javascript_tool via CDP when available.
    // CDP bypasses MV3 CSP limitations — full eval, async/await, fetch, etc.
    if (parsed.type === "tool_request" && parsed.method === "javascript_tool" && cdpManager.isAvailable()) {
      const code = parsed.params?.text ?? "";
      const tabId = parsed.params?.tabId as number | undefined;
      log("info", `CDP: intercepting javascript_tool (${code.slice(0, 80)})`);

      // A frozen page still runs synchronous code, but anything the code awaits
      // (timers, fetch callbacks, frameworks) would stall; wake it first.
      cdpManager.ensurePageAwake(tabId).then(() => cdpManager.evaluateJS(code, tabId)).then((cdpResult) => {
        const response = JSON.stringify({ type: "tool_response", result: cdpResult });
        log("debug", `CDP→native: ${response.slice(0, 200)}`);
        try { reply(response); } catch (e) {
          log("warn", `sendToNativeHost failed after CDP eval: ${(e as Error).message}`);
          for (const client of wsClients) { try { client.send(outJson); } catch {} }
        }
      }).catch((err) => {
        // CDP failed — fall through to extension DOM evaluator
        log("warn", `CDP eval failed, forwarding to extension: ${(err as Error).message}`);
        for (const client of wsClients) {
          try { client.send(outJson); } catch {}
        }
      });
      return; // CDP is handling this — don't forward to extension
    }

    // CDP intercept: computer screenshot via Page.captureScreenshot
    // The `computer` tool's screenshot action often fails through the MCP→socket→extension path
    // on Android because the pool client can't route tabId. CDP provides a reliable fallback.
    if (parsed.type === "tool_request" && parsed.method === "computer" &&
        parsed.params?.action === "screenshot" && cdpManager.isAvailable()) {
      const tabId = parsed.params?.tabId as number | undefined;
      log("info", `CDP: intercepting computer screenshot (tab ${tabId ?? "active"})`);
      cdpManager.captureScreenshot(tabId).then((cdpResult) => {
        if (cdpResult.data) {
          // Return as MCP image content matching CFC's expected format
          try {
            reply(JSON.stringify({
              type: "tool_response",
              result: {
                content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: cdpResult.data } }],
              },
            }));
          } catch (e) {
            log("warn", `sendToNativeHost failed after CDP screenshot: ${(e as Error).message}`);
            for (const client of wsClients) { try { client.send(outJson); } catch {} }
          }
        } else if (cdpResult.final) {
          // Edge is not in front: neither ADB nor the extension can capture it.
          log("warn", `CDP screenshot failed: ${cdpResult.error}`);
          try { reply(JSON.stringify({ type: "tool_response", error: cdpResult.error })); } catch {}
        } else {
          // CDP failed — forward to extension as fallback
          log("warn", `CDP screenshot failed: ${cdpResult.error}`);
          for (const client of wsClients) { try { client.send(outJson); } catch {} }
        }
      }).catch((err) => {
        log("warn", `CDP screenshot error: ${(err as Error).message}`);
        for (const client of wsClients) { try { client.send(outJson); } catch {} }
      });
      return;
    }

    // CDP intercept: computer zoom — screenshot + crop centered on coordinate
    if (parsed.type === "tool_request" && parsed.method === "computer" &&
        parsed.params?.action === "zoom" && cdpManager.isAvailable()) {
      const tabId = parsed.params?.tabId as number | undefined;
      const zoomFactor = (parsed.params?.zoom_factor as number) ?? 2;
      const coord = (parsed.params?.coordinate as number[]) ?? null;
      log("info", `CDP: intercepting computer zoom ×${zoomFactor} (tab ${tabId ?? "active"})`);
      cdpManager.captureScreenshot(tabId).then((cdpResult) => {
        if (!cdpResult.data) {
          log("warn", `CDP zoom screenshot failed: ${cdpResult.error}`);
          if (cdpResult.final) {
            try { reply(JSON.stringify({ type: "tool_response", error: cdpResult.error })); } catch {}
            return;
          }
          for (const client of wsClients) { try { client.send(outJson); } catch {} }
          return;
        }
        try {
          const { width, height, rgba } = decodePNG(cdpResult.data);
          const cx = coord?.[0] ?? Math.round(width / 2);
          const cy = coord?.[1] ?? Math.round(height / 2);
          const cropW = Math.round(width / zoomFactor);
          const cropH = Math.round(height / zoomFactor);
          const cropX = Math.max(0, Math.min(Math.round(cx - cropW / 2), width - cropW));
          const cropY = Math.max(0, Math.min(Math.round(cy - cropH / 2), height - cropH));
          const croppedRGBA = cropPixels(rgba, width, height, cropX, cropY, cropW, cropH);
          const pngBuf = encodePNG(croppedRGBA, cropW, cropH);
          const b64 = pngBuf.toString("base64");
          try {
            reply(JSON.stringify({
              type: "tool_response",
              result: {
                content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }],
              },
            }));
          } catch (e) {
            log("warn", `sendToNativeHost failed after CDP zoom: ${(e as Error).message}`);
            for (const client of wsClients) { try { client.send(outJson); } catch {} }
          }
        } catch (cropErr) {
          log("warn", `CDP zoom crop failed: ${(cropErr as Error).message}`);
          for (const client of wsClients) { try { client.send(outJson); } catch {} }
        }
      }).catch((err) => {
        log("warn", `CDP zoom error: ${(err as Error).message}`);
        for (const client of wsClients) { try { client.send(outJson); } catch {} }
      });
      return;
    }

    // CDP intercept: computer actions (click, type, key, scroll, drag, hover) via CDP Input domain
    // These fail through the MCP→socket→extension path on Android due to pool client tabRoutes.
    const CDP_ACTIONS = new Set([
      "left_click", "right_click", "double_click", "triple_click",
      "hover", "type", "key", "scroll", "left_click_drag",
    ]);
    if (parsed.type === "tool_request" && parsed.method === "computer" &&
        CDP_ACTIONS.has(parsed.params?.action as string) && cdpManager.isAvailable()) {
      const action = parsed.params!.action as string;
      const tabId = parsed.params?.tabId as number | undefined;
      log("info", `CDP: intercepting computer ${action} (tab ${tabId ?? "active"})`);
      // Input reaches a frozen page, but its handlers would not run until it
      // resumes; wake it first so the next read sees the page's reaction.
      cdpManager.ensurePageAwake(tabId)
        .then(() => cdpManager.dispatchComputerAction(action, (parsed.params ?? {}) as Record<string, unknown>, tabId))
        .then(async (cdpResult) => {
        if (cdpResult.result) {
          const note = await cdpManager.hiddenTabNote(tabId);
          try {
            reply(JSON.stringify({
              type: "tool_response",
              result: { result: cdpResult.result + note },
            }));
          } catch (e) {
            log("warn", `sendToNativeHost failed after CDP ${action}: ${(e as Error).message}`);
            for (const client of wsClients) { try { client.send(outJson); } catch {} }
          }
        } else {
          // CDP failed — forward to extension as fallback
          log("warn", `CDP ${action} failed: ${cdpResult.error}`);
          for (const client of wsClients) { try { client.send(outJson); } catch {} }
        }
      }).catch((err) => {
        log("warn", `CDP ${action} error: ${(err as Error).message}`);
        for (const client of wsClients) { try { client.send(outJson); } catch {} }
      });
      return;
    }

    // CDP intercept: resize_window via Emulation.setDeviceMetricsOverride
    if (parsed.type === "tool_request" && parsed.method === "resize_window" && cdpManager.isAvailable()) {
      const { width, height } = (parsed.params ?? {}) as { width?: number; height?: number };
      if (width && height) {
        log("info", `CDP: intercepting resize_window (${width}×${height})`);
        cdpManager.setDeviceMetrics(width, height, parsed.params?.tabId as number | undefined).then((r) => {
          try {
            reply(JSON.stringify({ type: "tool_response", result: r }));
          } catch (e) {
            log("warn", `sendToNativeHost failed after CDP resize: ${(e as Error).message}`);
            for (const client of wsClients) { try { client.send(outJson); } catch {} }
          }
        }).catch(() => {
          for (const client of wsClients) { try { client.send(outJson); } catch {} }
        });
        return;
      }
    }

    // CDP intercept: read_network_requests from CDP Network domain buffer
    if (parsed.type === "tool_request" && parsed.method === "read_network_requests" && cdpManager.isAvailable()) {
      const tabId = parsed.params?.tabId as number | undefined;
      const since = parsed.params?.since as number | undefined;
      const typeFilter = parsed.params?.type_filter as string | undefined;
      const cdpRequests = cdpManager.getNetworkRequests(tabId, since, typeFilter);
      if (cdpRequests.length > 0) {
        log("info", `CDP: returning ${cdpRequests.length} network requests`);
        try {
          reply(JSON.stringify({
            type: "tool_response",
            result: { result: cdpRequests, count: cdpRequests.length, source: "cdp" },
          }));
        } catch (e) {
          log("warn", `sendToNativeHost failed for network requests: ${(e as Error).message}`);
          // Fall through to extension's webRequest tracking
        }
        return;
      }
      // No CDP data yet — fall through to extension's webRequest tracking
    }

    // Extension page tools: a page Edge has frozen never answers its content
    // script, so detect that first instead of letting the caller wait 30 s.
    if (parsed.type === "tool_request" && EXTENSION_PAGE_TOOLS.has(parsed.method) &&
        typeof parsed.params?.tabId === "number" && cdpManager.isAvailable()) {
      const tabId = parsed.params.tabId as number;
      void (async () => {
        const awake = await cdpManager.ensurePageAwake(tabId);
        if (!awake.ok) {
          log("warn", `${parsed.method}: tab ${tabId} is frozen by Edge and was not woken: ${awake.reason}`);
          try {
            reply(JSON.stringify({
              type: "tool_response",
              error: `Tab ${tabId} is frozen by Edge (hidden while Edge is not the foreground app), so its page cannot run ${parsed.method}, ` +
                `and it was not woken because ${awake.reason}. Select the tab in Edge or bring Edge to the front and retry; ` +
                "synchronous javascript_tool code and computer input still reach it.",
            }));
          } catch { /* caller gone */ }
          return;
        }
        for (const client of wsClients) { try { client.send(outJson); } catch {} }
      })();
      return;
    }
  } catch {
    // If parse fails, forward as-is
  }

  for (const ws of wsClients) {
    try {
      ws.send(outJson);
    } catch (err) {
      log("error", "Failed to send to WS client:", err);
    }
  }
}

/** Forward a message from a WS client to the native host's stdin */
function sendToNativeHost(json: string): boolean {
  if (!nativeHost?.stdin) {
    log("error", "Cannot send to native host: not running or stdin closed");
    return false;
  }
  try {
    const encoded = encodeNativeMessage(json);
    nativeHost.stdin.write(encoded);
    log("debug", `ws→native: ${json.slice(0, 200)}`);
    return true;
  } catch (err) {
    log("error", "Failed to write to native host stdin:", err);
    return false;
  }
}

// --- WebSocket Server --------------------------------------------------------

const server: BridgeServer = createBridgeServer({
  hostname: WS_HOST,
  port: WS_PORT,

  async fetch(req, upgrade) {
    const url = new URL(req.url);

    // Direct MCP transport: no per-Codex relay subprocess.
    if (url.pathname === "/mcp") return handleMcpHttp(req);

    // Health check endpoint
    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          status: "ok",
          version: BRIDGE_VERSION,
          nativeHost: nativeHost !== null,
          clients: wsClients.size,
          uptime: process.uptime(),
          cdp: cdpManager.getStatus(),
          lastTool: lastToolName,
          lastToolTime: lastToolTime,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // Pen input is local-only and CDP-backed; no extension re-install is needed.
    if (url.pathname === "/pen-stroke" && req.method === "POST") {
      const origin = req.headers.get("origin");
      if (origin && origin !== url.origin) return new Response("Forbidden origin", { status: 403 });
      if (BRIDGE_TOKEN && req.headers.get("authorization") !== `Bearer ${BRIDGE_TOKEN}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!req.headers.get("content-type")?.startsWith("application/json")) {
        return new Response("Expected application/json", { status: 415 });
      }
      try {
        const raw = await req.text();
        if (Buffer.byteLength(raw) > 262144) return new Response("Stroke too large", { status: 413 });
        const params: unknown = JSON.parse(raw);
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Expected a stroke object");
        lastToolName = "pen_stroke";
        lastToolTime = new Date().toISOString();
        // Pen input goes to a renderer too; a frozen one never acknowledges it.
        await cdpManager.thawRenderers();
        const result = await cdpManager.penStroke(params as Record<string, unknown>);
        return Response.json({ result });
      } catch (error) {
        return Response.json({ error: (error as Error).message }, { status: 400 });
      }
    }

    // Shutdown endpoint — POST to gracefully stop the bridge
    if (url.pathname === "/shutdown" && req.method === "POST") {
      log("info", "Shutdown requested via HTTP");
      // Respond first, then shut down after a brief delay
      setTimeout(() => shutdown(), 200);
      return new Response(
        JSON.stringify({ status: "shutting_down" }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // Trigger GC on all page renderers via CDP Memory.simulatePressureNotification
    if (url.pathname === "/memory-pressure" && req.method === "POST") {
      const result = await cdpManager.simulateMemoryPressure();
      return new Response(
        JSON.stringify(result),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // GIF encoding endpoint — accepts JSON {frames: [{data, ts}], delay?, maxWidth?}
    if (url.pathname === "/gif" && req.method === "POST") {
      try {
        const body = await req.json() as { frames: Array<{ data: string }>; delay?: number; maxWidth?: number };
        const maxW = body.maxWidth ?? 480;
        const delayMs = body.delay ?? 500;
        log("info", `GIF: encoding ${body.frames.length} frames (maxW=${maxW}, delay=${delayMs}ms)`);

        const decodedFrames: Array<{ rgba: Uint8Array; width: number; height: number }> = [];
        for (const frame of body.frames) {
          const { width, height, rgba } = decodePNG(frame.data);
          const scaled = scalePixels(rgba, width, height, maxW);
          decodedFrames.push(scaled);
        }

        const gifBytes = encodeGIF(decodedFrames, delayMs);
        const gifB64 = Buffer.from(gifBytes).toString("base64");
        log("info", `GIF: encoded ${Math.round(gifBytes.length / 1024)}KB`);

        return new Response(
          JSON.stringify({ gif: `data:image/gif;base64,${gifB64}`, size: gifBytes.length }),
          { headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        log("error", `GIF encode failed: ${(err as Error).message}`);
        return new Response(
          JSON.stringify({ error: (err as Error).message }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // Image crop endpoint — accepts JSON {image: dataUrl, crop: {x,y,width,height}}
    if (url.pathname === "/crop" && req.method === "POST") {
      try {
        const body = await req.json() as { image: string; crop: { x: number; y: number; width: number; height: number } };
        const { width, height, rgba } = decodePNG(body.image);
        const { x: cx, y: cy, width: cw, height: ch } = body.crop;

        // Clamp crop to image bounds
        const clampX = Math.max(0, Math.min(cx, width - 1));
        const clampY = Math.max(0, Math.min(cy, height - 1));
        const clampW = Math.min(cw, width - clampX);
        const clampH = Math.min(ch, height - clampY);

        const croppedRGBA = cropPixels(rgba, width, height, clampX, clampY, clampW, clampH);
        const pngBuf = encodePNG(croppedRGBA, clampW, clampH);
        const pngB64 = pngBuf.toString("base64");

        return new Response(
          JSON.stringify({ image: `data:image/png;base64,${pngB64}` }),
          { headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ error: (err as Error).message }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // Extension source version — reports latest version from manifest on disk
    if (url.pathname === "/ext/version") {
      return new Response(
        JSON.stringify({ version: BRIDGE_VERSION, manifest: MANIFEST_PATH }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    // Trigger Termux:API notification to launch/restart bridge
    // Called by the extension when bridge appears to be down — responds with launch instructions
    if (url.pathname === "/ext/launch" && req.method === "POST") {
      // If we're serving this endpoint, bridge IS running — just return OK
      return new Response(
        JSON.stringify({ ok: true, version: BRIDGE_VERSION, pid: process.pid }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    // Build and serve fresh CRX from extension source directory
    if (url.pathname === "/ext/crx") {
      try {
        const extDir = resolve(SCRIPT_DIR, "edge-claude-ext");
        const pemPath = resolve(SCRIPT_DIR, "edge-claude-ext.pem");
        const crxName = `claude-code-bridge-v${BRIDGE_VERSION}.crx`;
        // Check root and dist/ directories for pre-built CRX
        const { existsSync } = require("fs");
        const candidates = [resolve(SCRIPT_DIR, crxName), resolve(SCRIPT_DIR, "dist", crxName)];
        const outPath = candidates.find(p => existsSync(p)) ?? candidates[0];

        // Rebuild CRX if source files are newer than existing CRX
        const crxExists = await fileExists(outPath);
        let needsBuild = !crxExists;
        if (crxExists) {
          const { statSync } = require("fs");
          const crxMtime = statSync(outPath).mtimeMs;
          // Check if any extension source file is newer
          for (const name of ["manifest.json", "background.js", "content.js", "popup.html", "popup.js"]) {
            try {
              const srcMtime = statSync(resolve(extDir, name)).mtimeMs;
              if (srcMtime > crxMtime) { needsBuild = true; break; }
            } catch { /* skip missing files */ }
          }
        }

        if (needsBuild) {
          // Try crx3 with full Termux path, then bare name
          const crx3Paths = ["/data/data/com.termux/files/usr/bin/crx3", "crx3"];
          let built = false;
          for (const crx3Bin of crx3Paths) {
            const result = runSync([crx3Bin, extDir, "-o", outPath, "-p", pemPath]);
            if (result.success) { built = true; break; }
          }
          if (!built) throw new Error("crx3 not found — install via: npm i -g crx3-utils");
        }

        if (!(await fileExists(outPath))) throw new Error("CRX file not found after build");

        const crxSize = await getFileSize(outPath);
        const crxStream = await createFileStream(outPath);
        log("info", `Serving CRX v${BRIDGE_VERSION} (${Math.round(crxSize / 1024)}KB, rebuilt=${needsBuild})`);
        return new Response(crxStream, {
          headers: {
            "Content-Type": "application/x-chrome-extension",
            "Content-Disposition": `attachment; filename="claude-code-bridge-v${BRIDGE_VERSION}.crx"`,
            "Content-Length": String(crxSize),
          },
        });
      } catch (err) {
        log("error", `CRX build failed: ${(err as Error).message}`);
        return new Response(
          JSON.stringify({ error: (err as Error).message }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // Test page — a proper HTML page for CFC tool testing
    if (url.pathname === "/test") {
      return new Response(TEST_PAGE_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Tool execution endpoint — POST /tool
    // Sends a tool_request to the extension via WS, waits for tool_response.
    // Different tabs process concurrently; same-tab requests serialize.
    if (url.pathname === "/tool" && req.method === "POST") {
      if (wsClients.size === 0) {
        // Edge may have been killed in the background; try to get it back first.
        const restored = await cdpManager.restoreExtension(() => wsClients.size > 0);
        if (!restored.ok) {
          return new Response(
            JSON.stringify({ error: `No extension connected: ${restored.reason}` }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
      }

      try {
        const body = (await req.json()) as {
          method: string;
          params?: Record<string, unknown>;
        };
        const toolStart = Date.now();
        const requestId = `req_${++toolRequestCounter}_${toolStart}`;
        const tabId = (body.params?.tabId as number) || 0; // 0 = default/unspecified tab
        const toolRequest = JSON.stringify({
          type: "tool_request",
          method: body.method,
          params: body.params ?? {},
          requestId,
        });

        lastToolName = body.method;
        lastToolTime = new Date().toISOString();
        // The screenshot intercept below bypasses handleNativeMessage's sweep.
        void cdpManager.thawRenderers();

        // Screenshot / zoom intercept. The extension can't capture on Edge
        // Android (no captureVisibleTab, CDP page endpoints unreachable from the
        // content script), so it returns an error / times out. Capture via the
        // bridge's own CDP connection instead — Page.captureScreenshot grabs the
        // tab's renderer surface (works with Edge backgrounded), falling back to
        // ADB screencap. On total failure, fall through to the extension so
        // desktop captureVisibleTab still works.
        if (body.method === "computer" &&
            (body.params?.action === "screenshot" || body.params?.action === "zoom")) {
          const action = body.params.action as string;
          const shotTabId = body.params.tabId as number | undefined;
          log("info", `HTTP /tool: intercepting computer ${action} via CDP/ADB capture (tab ${shotTabId ?? "active"})`);
          const shot = await cdpManager.captureScreenshot(shotTabId);
          if (shot.data) {
            let imgData = shot.data;
            if (action === "zoom") {
              try {
                const zoomFactor = (body.params.zoom_factor as number) ?? 2;
                const coord = (body.params.coordinate as number[]) ?? null;
                const { width, height, rgba } = decodePNG(shot.data);
                const cx = coord?.[0] ?? Math.round(width / 2);
                const cy = coord?.[1] ?? Math.round(height / 2);
                const cropW = Math.round(width / zoomFactor);
                const cropH = Math.round(height / zoomFactor);
                const cropX = Math.max(0, Math.min(Math.round(cx - cropW / 2), width - cropW));
                const cropY = Math.max(0, Math.min(Math.round(cy - cropH / 2), height - cropH));
                const croppedRGBA = cropPixels(rgba, width, height, cropX, cropY, cropW, cropH);
                imgData = encodePNG(croppedRGBA, cropW, cropH).toString("base64");
              } catch (cropErr) {
                log("warn", `HTTP /tool zoom crop failed, returning full screenshot: ${(cropErr as Error).message}`);
              }
            }
            return new Response(
              JSON.stringify({
                type: "tool_response",
                result: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: imgData } }] },
              }),
              { headers: { "Content-Type": "application/json" } },
            );
          }
          if (shot.final) {
            return new Response(
              JSON.stringify({ type: "tool_response", error: shot.error }),
              { headers: { "Content-Type": "application/json" } },
            );
          }
          log("warn", `HTTP /tool: ADB screencap failed (${shot.error ?? "unknown"}); forwarding ${action} to extension`);
          // fall through to normal extension dispatch
        }

        // Guard against unbounded queue growth
        const MAX_PENDING_TOOLS = 50;
        const totalQueued = pendingToolMap.size + Array.from(busyTabs.values()).reduce((acc, arr) => acc + arr.length, 0);
        if (totalQueued >= MAX_PENDING_TOOLS) {
          return new Response(
            JSON.stringify({ error: "Too many pending tool requests" }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }

        // Check if this tab is already processing a request
        const tabBusy = [...pendingToolMap.values()].some((e) => e.tabId === tabId);
        log("info", `HTTP /tool: ${body.method} [${requestId}] tab=${tabId} busy=${tabBusy} pending=${pendingToolMap.size}`);

        // Enqueue and wait — resolved by WS message handler on tool_response
        // Guard against double-settlement: timeout + WS response can race
        const result = await new Promise<unknown>((resolve) => {
          let settled = false;
          const safeResolve = (val: unknown) => {
            if (settled) return;
            settled = true;
            resolve(val);
          };

          const timeout = setTimeout(() => {
            // Timeout: clean up from pendingToolMap or busyTabs
            if (pendingToolMap.has(requestId)) {
              pendingToolMap.delete(requestId);
              drainTabQueue(tabId);
            } else {
              // Remove from tab queue
              const queue = busyTabs.get(tabId);
              if (queue) {
                const idx = queue.findIndex((e) => e.requestId === requestId);
                if (idx !== -1) queue.splice(idx, 1);
                if (queue.length === 0) busyTabs.delete(tabId);
              }
            }
            safeResolve({ type: "tool_response", error: "Tool call timed out (30s)" });
          }, HTTP_TOOL_TIMEOUT_MS);

          if (tabBusy) {
            // Same tab already in-flight — queue for later
            if (!busyTabs.has(tabId)) busyTabs.set(tabId, []);
            busyTabs.get(tabId)!.push({ requestJson: toolRequest, resolve: safeResolve, timeout, requestId, tabId });
          } else {
            // Tab is free — send immediately. Mirror drainTabQueue: if every
            // client just disconnected, fail fast instead of waiting 30s.
            pendingToolMap.set(requestId, { resolve: safeResolve, timeout, tabId });
            const sent = sendToolRequest(requestId, toolRequest);
            if (!sent) {
              pendingToolMap.delete(requestId);
              clearTimeout(timeout);
              safeResolve({ type: "tool_response", error: "All bridge clients disconnected before dispatch" });
            }
          }
        });

        // Per-tool outcome and duration, so background slowdowns and timeouts
        // show up in the log rather than only in the caller's transcript.
        const toolError = (result as { error?: unknown; result?: { error?: unknown } } | null);
        const errText = toolError?.error ?? toolError?.result?.error;
        log(errText ? "warn" : "info",
          `HTTP /tool: ${body.method} [${requestId}] ${errText ? `failed: ${String(errText).slice(0, 160)}` : "ok"} in ${Date.now() - toolStart} ms`);

        return new Response(
          JSON.stringify(result),
          { headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ error: (err as Error).message }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // WebSocket upgrade
    if (url.pathname === "/ws" || url.pathname === "/") {
      // Token auth check (if configured)
      if (BRIDGE_TOKEN) {
        const token =
          url.searchParams.get("token") ??
          req.headers.get("x-bridge-token") ??
          "";
        if (token !== BRIDGE_TOKEN) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      const success = upgrade({ authenticated: true });
      if (success) return undefined;
      return new Response("WebSocket upgrade failed", { status: 500 });
    }

    return new Response("Not Found", { status: 404 });
  },

  websocket: {
    open(ws) {
      log("info", `WS client connected (total: ${wsClients.size + 1})`);
      wsClients.add(ws);

      // Cancel any pending native-host shutdown — a fresh client is here.
      if (nativeHostKillTimer) {
        clearTimeout(nativeHostKillTimer);
        nativeHostKillTimer = null;
      }

      // Spawn native host on first connection
      if (!nativeHost) {
        spawnNativeHost();
      }

      // Send initial status
      ws.send(
        JSON.stringify({
          type: "bridge_connected",
          version: BRIDGE_VERSION,
          nativeHost: nativeHost !== null,
        })
      );
    },

    message(ws, message) {
      const json = typeof message === "string" ? message : Buffer.from(message).toString("utf-8");

      try {
        const parsed = JSON.parse(json);
        log("debug", `WS message type: ${parsed.type}`);

        // Respond to extension keepalive pings so it can detect zombie connections
        if (parsed.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
          return;
        }

        // Tab removed — trigger CDP memory pressure on surviving renderers after a short delay
        // to let the browser finish tearing down the closed renderer process
        if (parsed.type === "tab_removed") {
          log("info", `Tab ${parsed.tabId} removed (mcp=${parsed.wasMcpTab}), scheduling memory pressure`);
          setTimeout(() => cdpManager.simulateMemoryPressure(), 2000);
        }

        // Cache tab URLs from tabs_context_mcp responses for CDP target mapping
        if (parsed.type === "tool_response" && parsed.result?.result?.tabs) {
          const tabs = parsed.result.result.tabs;
          log("debug", `CDP: caching ${tabs.length} tab URLs from tabs_context_mcp`);
          for (const tab of tabs) {
            if (tab.id && tab.url) {
              cdpManager.cacheTabUrl(tab.id, tab.url);
            }
          }
        }

        // Route tool_response to pending HTTP /tool caller via requestId
        if (parsed.type === "tool_response" && pendingToolMap.size > 0) {
          let matched = false;

          if (parsed.requestId && pendingToolMap.has(parsed.requestId)) {
            // requestId match — parallel dispatch
            const entry = pendingToolMap.get(parsed.requestId)!;
            pendingToolMap.delete(parsed.requestId);
            clearTimeout(entry.timeout);
            if ("method" in parsed) delete parsed.method;
            log("debug", `HTTP /tool response [${parsed.requestId}] (${pendingToolMap.size} pending): ${json.slice(0, 200)}`);
            entry.resolve(parsed);
            // Drain next request for this tab
            drainTabQueue(entry.tabId);
            matched = true;
          } else if (!parsed.requestId) {
            // Backward compat: no requestId — resolve oldest entry (FIFO fallback)
            const firstKey = pendingToolMap.keys().next().value;
            if (firstKey) {
              const entry = pendingToolMap.get(firstKey)!;
              pendingToolMap.delete(firstKey);
              clearTimeout(entry.timeout);
              if ("method" in parsed) delete parsed.method;
              log("debug", `HTTP /tool response (FIFO fallback, ${pendingToolMap.size} pending): ${json.slice(0, 200)}`);
              entry.resolve(parsed);
              drainTabQueue(entry.tabId);
              matched = true;
            }
          }

          if (matched) return;
        }

        // Fix tool_response: strip `method` field so cli.js response classifier
        // (j7z: "result" in A || "error" in A) matches before the notification
        // classifier (M7z: "method" in A). Without this, responses are
        // misclassified as notifications and the tool call times out.
        if (parsed.type === "tool_response" && "method" in parsed) {
          delete parsed.method;
          const fixed = JSON.stringify(parsed);
          log("debug", `Stripped method from tool_response: ${fixed.slice(0, 200)}`);
          if (!sendToNativeHost(fixed)) {
            ws.send(JSON.stringify({ type: "error", error: "Native host not available" }));
          }
          return;
        }

        // Forward to native host as-is
        if (!sendToNativeHost(json)) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "Native host not available",
            })
          );
        }
      } catch (err) {
        log("error", "Invalid JSON from WS client:", err);
        ws.send(
          JSON.stringify({
            type: "error",
            error: "Invalid JSON message",
          })
        );
      }
    },

    close(ws) {
      wsClients.delete(ws);
      log("info", `WS client disconnected (remaining: ${wsClients.size})`);

      // Last client gone — fail any in-flight HTTP /tool requests immediately
      // instead of letting them block for the full 30s timeout.
      if (wsClients.size === 0 && (pendingToolMap.size > 0 || busyTabs.size > 0)) {
        log("warn", `Rejecting ${pendingToolMap.size} pending + ${busyTabs.size} queued tool request(s) — extension disconnected`);
        rejectAllPendingTools("Extension disconnected before tool response");
      }

      // Shut down native host if no clients (cancel any prior schedule first to
      // avoid stacking timers across rapid disconnect/reconnect cycles).
      if (wsClients.size === 0 && nativeHost) {
        if (nativeHostKillTimer) clearTimeout(nativeHostKillTimer);
        log("info", "No clients remaining, stopping native host in 30s");
        nativeHostKillTimer = setTimeout(() => {
          nativeHostKillTimer = null;
          if (wsClients.size === 0 && nativeHost) {
            log("info", "Stopping native host (no clients)");
            nativeHost.kill();
            nativeHost = null;
          }
        }, 30_000);
      }
    },

  },
  maxPayloadLength: MAX_MESSAGE_SIZE,
  idleTimeout: 120, // seconds
});

// --- Heartbeat ---------------------------------------------------------------

setInterval(() => {
  for (const ws of wsClients) {
    try {
      ws.send(JSON.stringify({ type: "heartbeat", timestamp: Date.now() }));
    } catch {
      // Client will be cleaned up via close handler
    }
  }
}, HEARTBEAT_INTERVAL_MS);

// --- Graceful Shutdown -------------------------------------------------------

function shutdown(): void {
  log("info", "Shutting down bridge...");

  // Close all WS clients
  for (const ws of wsClients) {
    try {
      ws.close(1001, "Bridge shutting down");
    } catch {}
  }
  wsClients.clear();

  // Kill native host
  if (nativeHost) {
    nativeHost.kill();
    nativeHost = null;
  }

  // Clean up CDP connection and ADB forward (cleanup starts reconnect timer — stop it for shutdown)
  cdpManager.cleanup();
  cdpManager.stopReconnectForShutdown();

  // Post a "stopped" notification (replaces the running one via same tag)
  adbNotify("cfc-bridge", "CFC Bridge stopped", "Bridge is no longer running");

  server.stop();
  log("info", "Bridge stopped");
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// --- Startup -----------------------------------------------------------------

log("info", `Claude Chrome Bridge v${BRIDGE_VERSION} started on ws://${WS_HOST}:${WS_PORT}`);
log("info", `CLI path: ${CLI_PATH}`);
log("info", `Auth: ${BRIDGE_TOKEN ? "token required" : "open (localhost only)"}`);

// Attempt CDP connection on startup (non-blocking — CDP is optional).
// If it fails, a persistent reconnect timer retries every 60s until Edge/ADB is available.
cdpManager.connect().then((ok) => {
  if (ok) {
    log("info", `CDP: ready (${JSON.stringify(cdpManager.getStatus())})`);
  } else {
    log("info", "CDP: not available at startup — reconnect timer will retry periodically");
    cdpManager.startReconnectTimer();
  }
});

log("info", "Waiting for WebSocket connections...");

// Post status notification via ADB (bypasses Bun's broken termux-api IPC)
// NOTE: Bun.spawn breaks termux-api-broadcast's abstract socket IPC — the Termux:API
// Android app never connects back to the socket. ADB cmd notification works reliably.
adbNotify("cfc-bridge", `CFC Bridge v${BRIDGE_VERSION}`, `Running on :${WS_PORT} (PID ${process.pid})`);

// --- Test page HTML ----------------------------------------------------------

const TEST_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CFC Bridge Test Page</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#0d1117;color:#c9d1d9;font-family:-apple-system,system-ui,sans-serif;padding:20px;min-height:100vh}
  h1{font-size:20px;color:#f0f6fc;margin-bottom:4px}
  .sub{font-size:12px;color:#8b949e;margin-bottom:20px}
  .card{background:#161b22;border:1px solid #21262d;border-radius:10px;padding:14px;margin-bottom:12px}
  .card h2{font-size:14px;color:#58a6ff;margin-bottom:8px}
  label{display:block;font-size:12px;color:#8b949e;margin-bottom:4px}
  input,select,textarea{width:100%;padding:8px 10px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#c9d1d9;font-size:13px;margin-bottom:8px;font-family:inherit}
  textarea{min-height:60px;resize:vertical}
  button{padding:8px 16px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#c9d1d9;font-size:12px;cursor:pointer;margin-right:6px;margin-bottom:6px}
  button:hover{background:#30363d}
  button.primary{background:#238636;border-color:#2ea043;color:#fff}
  .badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600}
  .badge.green{background:#23863633;color:#3fb950}
  .badge.blue{background:#388bfd33;color:#58a6ff}
  .badge.yellow{background:#d2992233;color:#d29922}
  #output{font-family:"SF Mono",monospace;font-size:11px;background:#010409;border:1px solid #21262d;border-radius:6px;padding:10px;max-height:200px;overflow-y:auto;white-space:pre-wrap;word-break:break-all;color:#7ee787}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .grid .card{margin-bottom:0}
  .stat{font-size:24px;font-weight:700;color:#f0f6fc;font-family:monospace}
  .stat-label{font-size:10px;color:#8b949e;text-transform:uppercase}
  a{color:#58a6ff;text-decoration:none}
  a:hover{text-decoration:underline}
</style>
</head>
<body>
<h1>CFC Bridge Test Page</h1>
<p class="sub">Interactive test surface for Claude in Chrome tools &mdash; served from bridge at 127.0.0.1:${WS_PORT}</p>

<div class="grid">
  <div class="card"><div class="stat" id="clock">--:--:--</div><div class="stat-label">Live Clock</div></div>
  <div class="card"><div class="stat" id="counter">0</div><div class="stat-label">Click Counter</div></div>
</div>

<div class="card">
  <h2>Form Elements</h2>
  <label for="name-input">Name</label>
  <input id="name-input" type="text" placeholder="Enter your name..." value="">
  <label for="email-input">Email</label>
  <input id="email-input" type="email" placeholder="user@example.com" value="">
  <label for="color-select">Favorite Color</label>
  <select id="color-select">
    <option value="">Select...</option>
    <option value="red">Red</option>
    <option value="green">Green</option>
    <option value="blue">Blue</option>
    <option value="purple">Purple</option>
  </select>
  <label for="notes-textarea">Notes</label>
  <textarea id="notes-textarea" placeholder="Type notes here..."></textarea>
  <label><input type="checkbox" id="agree-checkbox"> I agree to the terms</label>
</div>

<div class="card">
  <h2>Interactive Elements</h2>
  <button class="primary" id="btn-increment" onclick="increment()">Increment Counter</button>
  <button id="btn-reset" onclick="resetCounter()">Reset</button>
  <button id="btn-timestamp" onclick="addTimestamp()">Add Timestamp</button>
  <button id="btn-toggle" onclick="toggleTheme()">Toggle Theme</button>
  <div style="margin-top:8px">
    <span class="badge green">Connected</span>
    <span class="badge blue">v1.0</span>
    <span class="badge yellow">Test Mode</span>
  </div>
</div>

<div class="card">
  <h2>Output Console</h2>
  <div id="output">Ready for testing...</div>
</div>

<div class="card">
  <h2>Navigation Links</h2>
  <a href="#section-top" id="link-top">Back to top</a> &middot;
  <a href="http://127.0.0.1:${WS_PORT}/health" id="link-health">Bridge Health</a> &middot;
  <a href="http://127.0.0.1:${WS_PORT}/test" id="link-reload">Reload Test Page</a>
</div>

<script>
  let count = 0;
  function increment() { count++; document.getElementById('counter').textContent = count; log('Counter: ' + count); }
  function resetCounter() { count = 0; document.getElementById('counter').textContent = 0; log('Counter reset'); }
  function addTimestamp() { log('Timestamp: ' + new Date().toISOString()); }
  function toggleTheme() {
    const b = document.body;
    const isDark = b.style.background !== 'white';
    b.style.background = isDark ? 'white' : '#0d1117';
    b.style.color = isDark ? '#1a1a1a' : '#c9d1d9';
    log('Theme: ' + (isDark ? 'light' : 'dark'));
  }
  function log(msg) {
    const el = document.getElementById('output');
    el.textContent += '\\n' + msg;
    el.scrollTop = el.scrollHeight;
  }
  setInterval(() => {
    document.getElementById('clock').textContent = new Date().toTimeString().slice(0, 8);
  }, 1000);
  document.getElementById('clock').textContent = new Date().toTimeString().slice(0, 8);
</script>
</body>
</html>`;
