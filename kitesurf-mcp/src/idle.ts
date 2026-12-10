/**
 * Idle shutdown for the shared Kitesurf engine.
 *
 * Every Claude Code session starts its own kitesurf-mcp server, and all of them share one engine
 * per port. An idle engine still holds 300-750 MB (most of it ends up in swap), and on this phone
 * that memory pressure is what gets Edge killed in the background. Kitesurf also keeps a client's
 * tabs for as long as its CDP socket is open, so a server that connected once held its tabs for
 * the life of the session (days).
 *
 * Each server therefore keeps a lease, `run/clients-<port>/<pid>`, whose mtime is the time of its
 * last tool call, and checks once a minute:
 * - its own connection: after `idleMs` without a call it disconnects (Kitesurf drops its tabs)
 *   and removes its lease;
 * - the engine: when no live server has a lease younger than `idleMs`, and the engine itself was
 *   started longer than `idleMs` ago, it stops the engine.
 *
 * Any server can stop the engine, including one that never used it, so an engine whose servers
 * were all killed is still stopped by the next session's server. The next tool call starts the
 * engine again (autostart), which takes a few seconds.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kitesurfHome, livePid, resolvePort, stop, type Log } from "./runtime.ts";

/** Default idle period before a connection is dropped and the engine stopped. */
export const DEFAULT_IDLE_MS = 10 * 60_000;
/** How often each server checks (more often for idle periods under two minutes, e.g. in tests). */
const CHECK_INTERVAL_MS = 60_000;

/** Reads `KITESURF_IDLE_STOP_MIN` (minutes; 0 turns idle shutdown off). */
export const idleMsFromEnv = (): number => {
  const raw = process.env.KITESURF_IDLE_STOP_MIN;
  if (raw === undefined || raw === "") return DEFAULT_IDLE_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) throw new Error(`KITESURF_IDLE_STOP_MIN must be >= 0, got ${raw}`);
  return minutes * 60_000;
};

/** What the monitor needs from the browser session. */
export interface IdleSession {
  /** Whether this server currently holds a CDP connection. */
  isConnected(): boolean;
  /** Closes the CDP connection (the engine then discards this session's tabs). */
  disconnect(): Promise<void>;
}

/** Whether a process exists. Signal 0 checks without sending anything. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Tracks this server's activity and stops idle connections and engines. */
export class IdleMonitor {
  private readonly port: number;
  private readonly dir: string;
  private readonly lease: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Calls in progress; a long navigate must not count as idle. */
  private busy = 0;
  private lastActivity = 0;

  constructor(
    private readonly session: IdleSession,
    private readonly idleMs: number,
    port: number | undefined,
    private readonly log: Log,
  ) {
    this.port = resolvePort(port);
    this.dir = join(kitesurfHome(), "run", `clients-${this.port}`);
    this.lease = join(this.dir, String(process.pid));
  }

  /** Starts the periodic check. Does nothing when idle shutdown is off. */
  start(): void {
    if (this.idleMs <= 0 || this.timer) return;
    const every = Math.min(CHECK_INTERVAL_MS, Math.max(1_000, this.idleMs / 2));
    this.timer = setInterval(() => void this.check().catch((e) => this.log(`idle check failed: ${e}`)), every);
    // The interval must not keep the process alive after stdin closes.
    this.timer.unref();
  }

  /** Marks the start of a tool call; pair with {@link end}. */
  begin(): void {
    this.busy++;
    this.touch();
  }

  /** Marks the end of a tool call. */
  end(): void {
    this.busy = Math.max(0, this.busy - 1);
    this.touch();
  }

  /** Removes this server's lease (on exit). */
  release(): void {
    if (this.timer) clearInterval(this.timer);
    rmSync(this.lease, { force: true });
  }

  /** Records activity now, in memory and in the lease file other servers read. */
  private touch(): void {
    this.lastActivity = Date.now();
    if (this.idleMs <= 0) return;
    try {
      if (!existsSync(this.lease)) {
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(this.lease, "");
      } else {
        const now = new Date();
        utimesSync(this.lease, now, now);
      }
    } catch (error) {
      this.log(`could not write lease ${this.lease}: ${error}`);
    }
  }

  /** Newest activity among live servers' leases; removes leases of servers that are gone. */
  private newestLease(): number {
    if (!existsSync(this.dir)) return 0;
    let newest = 0;
    for (const name of readdirSync(this.dir)) {
      const path = join(this.dir, name);
      const pid = Number(name);
      if (!Number.isInteger(pid) || !alive(pid)) {
        rmSync(path, { force: true });
        continue;
      }
      try {
        newest = Math.max(newest, statSync(path).mtimeMs);
      } catch {
        // Removed meanwhile.
      }
    }
    return newest;
  }

  /** When the engine on this port was started, from its pid file; 0 when unknown. */
  private engineStartedAt(pid: number): number {
    const pidFile = join(kitesurfHome(), "run", `kitesurf-${this.port}.pid`);
    try {
      const recorded = Number(readFileSync(pidFile, "utf8").trim());
      return recorded === pid ? statSync(pidFile).mtimeMs : 0;
    } catch {
      return 0;
    }
  }

  /** One idle check; public for tests. */
  async check(now = Date.now()): Promise<void> {
    if (this.busy > 0) return;
    if (now - this.lastActivity >= this.idleMs) {
      if (this.session.isConnected()) {
        this.log(`idle for ${Math.round((now - this.lastActivity) / 60_000)} min: disconnecting (tabs are discarded)`);
        await this.session.disconnect();
      }
      // Also when another server already stopped the engine and closed the connection.
      rmSync(this.lease, { force: true });
    }
    const pid = livePid(this.port);
    if (pid === null) return;
    if (now - this.newestLease() < this.idleMs) return;
    if (now - this.engineStartedAt(pid) < this.idleMs) return;
    this.log(`no session used the engine on :${this.port} for ${this.idleMs / 60_000} min: stopping pid ${pid}`);
    await stop(this.port);
  }
}
