/**
 * claude-handoff — automatic context handoff + compaction for Claude Code sessions in tmux.
 *
 * Two jobs, one file (run with Node's built-in TypeScript type stripping, no build step):
 *
 *   1. Context check (Stop hook, automatic). Claude Code runs `claude-handoff hook` at the end of
 *      every assistant turn. It reads the session transcript, takes the token count of the latest
 *      main-thread request (= current context size) and, once it passes the threshold, blocks the
 *      stop once with a reason that tells the model to run the CONTEXT HANDOFF procedure.
 *
 *   2. Compaction (model calls `claude-handoff compact "<instruction>"`, hook delivers it). The
 *      command finds the tmux pane that hosts this Claude Code process and queues a request. When
 *      the turn ends, the Stop hook starts a detached sender that waits until the pane is idle
 *      (no "esc to interrupt", empty input box) and types `/compact <instruction>` + Enter.
 *      Typing must wait for the turn to end: input sent mid-turn is queued as a user message.
 *
 * Subcommands:
 *   usage   [--session <id>] [--json]   print the context size of a session (default: own session)
 *   compact "<instruction>" [--now]     queue /compact for this session's pane (--now: send at once
 *                                       in the background, for use outside a turn, e.g. a shell)
 *   hook                                Stop-hook entry point (reads hook JSON on stdin)
 *   send    <request.json>              internal: wait for idle, then type the command
 *
 * Environment:
 *   CLAUDE_HANDOFF_THRESHOLD  tokens before the first nudge (default 500000)
 *   CLAUDE_HANDOFF_STEP       further tokens before nudging again (default 100000)
 *   CLAUDE_HANDOFF_DIR        state directory (default ~/.claude/handoff)
 */
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of this script, used to re-launch itself as the detached sender. */
const SELF = fileURLToPath(import.meta.url);
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
const STATE_DIR = process.env.CLAUDE_HANDOFF_DIR ?? join(CONFIG_DIR, "handoff");
const THRESHOLD = intFromEnv("CLAUDE_HANDOFF_THRESHOLD", 500_000);
const STEP = intFromEnv("CLAUDE_HANDOFF_STEP", 100_000);
const LOG_FILE = join(STATE_DIR, "handoff.log");

/** How long the sender waits for an idle pane before giving up (ms). */
const SEND_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 1_000;
/** Consecutive idle polls required before typing, so a turn that is just starting is not hit. */
const IDLE_POLLS_REQUIRED = 3;
/** The status-bar hint Claude Code shows only while a turn is running. */
const BUSY_MARKER = "esc to interrupt";
/** Claude Code's input prompt: "❯" followed by a no-break space. */
const PROMPT_PREFIX = "❯ ";

/** Token usage block of an assistant transcript entry (fields this tool reads). */
interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Context measurement taken from a transcript. */
interface ContextReading {
  tokens: number;
  model: string;
  timestamp: string;
}

/** A queued /compact request, written by `compact` and consumed by the hook/sender. */
interface CompactRequest {
  sessionId: string;
  pane: string;
  claudePid: number;
  instruction: string;
  createdAt: string;
}

/** The Stop-hook payload fields this tool reads. */
interface StopHookInput {
  session_id?: string;
  transcript_path?: string;
  stop_hook_active?: boolean;
}

/** Per-session nudge bookkeeping. */
interface NudgeState {
  nudgedAtTokens: number;
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(message: string): void {
  mkdirSync(STATE_DIR, { recursive: true });
  appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
}

/** Write JSON atomically (temp file + rename) so a concurrent reader never sees half a file. */
function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const requestPath = (sessionId: string): string => join(STATE_DIR, `${sessionId}.compact.json`);
const statePath = (sessionId: string): string => join(STATE_DIR, `${sessionId}.state.json`);

// ---------------------------------------------------------------------------------------------
// Context measurement
// ---------------------------------------------------------------------------------------------

/** Locate a session's transcript: ~/.claude/projects/<mangled-cwd>/<session-id>.jsonl. */
function findTranscript(sessionId: string): string | undefined {
  const projects = join(CONFIG_DIR, "projects");
  if (!existsSync(projects)) return undefined;
  for (const dir of readdirSync(projects)) {
    const candidate = join(projects, dir, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Read the last `bytes` of a file (whole file if smaller). Transcripts can be tens of MB. */
function readTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Context size after the latest main-thread assistant message: everything the request sent
 * (uncached input + cache reads + cache writes) plus what the model produced, which the next
 * request will carry. Synthetic entries (no API call) and sidechain entries are skipped.
 */
function readContext(transcriptPath: string): ContextReading | undefined {
  // Grow the window until an assistant entry with usage (or a compaction) is found (a long tool result can push
  // the last one beyond a small tail).
  for (const window of [1 << 20, 8 << 20, Number.MAX_SAFE_INTEGER]) {
    const lines = readTail(transcriptPath, window).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"usage"') && !line.includes('"compact_boundary"')) continue;
      let entry: {
        type?: string; subtype?: string; isSidechain?: boolean; timestamp?: string;
        message?: { model?: string; usage?: Usage };
        compactMetadata?: { postTokens?: number };
      };
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // first line of a tail window is usually cut in half
      }
      // A compaction newer than every assistant message: the context is now its post size.
      if (entry.subtype === "compact_boundary") {
        const post = entry.compactMetadata?.postTokens;
        if (typeof post === "number") {
          return { tokens: post, model: "(compacted)", timestamp: entry.timestamp ?? "" };
        }
        continue;
      }
      const usage = entry.message?.usage;
      const model = entry.message?.model ?? "";
      if (entry.type !== "assistant" || entry.isSidechain || !usage || model === "<synthetic>") {
        continue;
      }
      const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
        + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
      return { tokens, model, timestamp: entry.timestamp ?? "" };
    }
    // The window already covered the whole file: there is nothing further back to read.
    if (window >= statSync(transcriptPath).size) break;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// tmux pane discovery
// ---------------------------------------------------------------------------------------------

function tmux(args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("tmux", args, { encoding: "utf8" });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

function parentPid(pid: number): number | undefined {
  try {
    const m = /^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

function exePath(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return undefined;
  }
}

/**
 * The tmux pane whose shell is an ancestor of `claudePid`. Refuses (returns undefined) when
 * another process running the same executable sits between them: that means `claudePid` is a
 * nested session (e.g. `claude -p` started by a tool call) and the pane belongs to its parent,
 * which must not receive this session's /compact.
 */
function findPane(claudePid: number): string | undefined {
  const panes = new Map<number, string>();
  for (const line of tmux(["list-panes", "-a", "-F", "#{pane_pid} #{pane_id}"]).out.split("\n")) {
    const [pid, id] = line.trim().split(" ");
    if (pid && id) panes.set(Number(pid), id);
  }
  const ownExe = exePath(claudePid);
  for (let pid = parentPid(claudePid); pid !== undefined && pid > 1; pid = parentPid(pid)) {
    const pane = panes.get(pid);
    if (pane) return pane;
    if (ownExe !== undefined && exePath(pid) === ownExe) return undefined;
  }
  return undefined;
}

/** True while `claudePid` is alive and still hosted by `pane`. */
function paneStillHosts(pane: string, claudePid: number): boolean {
  return existsSync(`/proc/${claudePid}`) && findPane(claudePid) === pane;
}

// ---------------------------------------------------------------------------------------------
// Pane state
// ---------------------------------------------------------------------------------------------

interface PaneState {
  busy: boolean;
  /** Text typed in the input box (dim prompt suggestions excluded), or undefined if no prompt. */
  input: string | undefined;
}

/**
 * Read the visible screen with escape codes. Prompt suggestions are drawn dim (SGR 2), so dim
 * runs are removed before deciding whether the user has typed something.
 */
function readPane(pane: string): PaneState | undefined {
  const r = tmux(["capture-pane", "-p", "-e", "-t", pane]);
  if (!r.ok) return undefined;
  const lines = r.out.split("\n");
  const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
  const busy = lines.slice(-6).some((l) => plain(l).includes(BUSY_MARKER));
  let input: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!plain(lines[i]).includes(PROMPT_PREFIX)) continue;
    const withoutDim = lines[i].replace(/\x1b\[2m[\s\S]*?\x1b\[(?:0|22)?m/g, "");
    const text = plain(withoutDim);
    input = text.slice(text.indexOf(PROMPT_PREFIX) + PROMPT_PREFIX.length).trim();
    break;
  }
  return { busy, input };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------------------------

function ownSessionId(): string {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id) throw new Error("CLAUDE_CODE_SESSION_ID is not set: run this from a Claude Code session");
  return id;
}

function cmdUsage(args: string[]): number {
  const i = args.indexOf("--session");
  const sessionId = i >= 0 ? args[i + 1] : ownSessionId();
  const transcript = findTranscript(sessionId);
  if (!transcript) {
    console.error(`no transcript found for session ${sessionId}`);
    return 1;
  }
  const reading = readContext(transcript);
  if (!reading) {
    console.error(`no assistant usage recorded yet in ${transcript}`);
    return 1;
  }
  const over = reading.tokens >= THRESHOLD;
  if (args.includes("--json")) {
    console.log(JSON.stringify({ sessionId, ...reading, threshold: THRESHOLD, over }));
  } else {
    console.log(`${reading.tokens} tokens (${Math.round(reading.tokens / 1000)}k of `
      + `${THRESHOLD / 1000}k threshold) ${over ? "OVER: do the CONTEXT HANDOFF" : "ok"}`);
  }
  return 0;
}

function cmdCompact(args: string[]): number {
  const now = args.includes("--now");
  const instruction = args.filter((a) => a !== "--now").join(" ").replace(/\s+/g, " ").trim();
  if (!instruction) {
    console.error('usage: claude-handoff compact "<where and how to continue>" [--now]');
    return 2;
  }
  const sessionId = ownSessionId();
  const claudePid = Number(process.env.CLAUDE_PID);
  if (!Number.isInteger(claudePid) || claudePid <= 1) {
    console.error("CLAUDE_PID is not set: run this from a Claude Code session's Bash tool");
    return 1;
  }
  const pane = findPane(claudePid);
  if (!pane) {
    console.error(`Claude Code (pid ${claudePid}) is not running directly in a tmux pane; `
      + "print the /compact line for the user instead");
    return 1;
  }
  const request: CompactRequest = {
    sessionId, pane, claudePid, instruction, createdAt: new Date().toISOString(),
  };
  const path = requestPath(sessionId);
  writeJsonAtomic(path, request);
  log(`queued compact for ${sessionId} on ${pane}: ${instruction}`);
  if (now) {
    launchSender(path);
    console.log(`sending /compact to ${pane} once it is idle`);
  } else {
    console.log(`queued: /compact will be typed into ${pane} when this turn ends. `
      + "End the turn now without further tool calls.");
  }
  return 0;
}

/** Start the sender in its own session so it outlives the hook and Claude Code's process group. */
function launchSender(path: string): void {
  // Claim the request first so a second Stop event cannot start a second sender.
  const claimed = `${path}.sending`;
  renameSync(path, claimed);
  const child = spawn(process.execPath, [...process.execArgv, SELF, "send", claimed], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

async function cmdHook(): Promise<number> {
  const raw = readFileSync(0, "utf8");
  const input = (raw.trim() ? JSON.parse(raw) : {}) as StopHookInput;
  const sessionId = input.session_id;
  if (!sessionId) return 0;

  // 1. A queued /compact: hand it to the sender and let the turn end normally.
  const request = requestPath(sessionId);
  if (existsSync(request)) {
    launchSender(request);
    log(`hook: launched sender for ${sessionId}`);
    return 0;
  }

  // 2. Context check.
  const transcript = input.transcript_path ?? findTranscript(sessionId);
  if (!transcript || !existsSync(transcript)) return 0;
  const reading = readContext(transcript);
  if (!reading) return 0;
  const state = statePath(sessionId);
  if (reading.tokens < THRESHOLD) {
    rmSync(state, { force: true }); // compacted (or never crossed): re-arm
    return 0;
  }
  // Never block twice in a row: this stop was itself caused by our previous block.
  if (input.stop_hook_active) return 0;
  const previous = readJson<NudgeState>(state);
  if (previous && reading.tokens < previous.nudgedAtTokens + STEP) return 0;
  writeJsonAtomic(state, { nudgedAtTokens: reading.tokens } satisfies NudgeState);
  log(`hook: nudged ${sessionId} at ${reading.tokens} tokens`);
  const k = Math.round(reading.tokens / 1000);
  process.stdout.write(JSON.stringify({
    decision: "block",
    reason: `Context is at ${k}k tokens (threshold ${THRESHOLD / 1000}k). If this is a clean task `
      + "boundary, do the CONTEXT HANDOFF from ~/.claude/CLAUDE.md now: update and commit the "
      + "handoff docs, then run `claude-handoff compact \"<where and how to continue>\"` and end "
      + "the turn. If you are mid-task or waiting on the user, say so in one line and stop; you "
      + "will be reminded again later.",
  }));
  return 0;
}

async function cmdSend(args: string[]): Promise<number> {
  const path = args[0];
  const request = path ? readJson<CompactRequest>(path) : undefined;
  if (!path || !request) {
    log(`send: unreadable request ${path ?? "(none)"}`);
    return 1;
  }
  const command = `/compact ${request.instruction}`;
  const deadline = Date.now() + SEND_TIMEOUT_MS;
  let idlePolls = 0;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (!paneStillHosts(request.pane, request.claudePid)) {
      log(`send: ${request.pane} no longer hosts pid ${request.claudePid}; dropped`);
      rmSync(path, { force: true });
      return 1;
    }
    const pane = readPane(request.pane);
    const idle = pane !== undefined && !pane.busy && pane.input === "";
    idlePolls = idle ? idlePolls + 1 : 0;
    if (idlePolls < IDLE_POLLS_REQUIRED) continue;

    tmux(["send-keys", "-t", request.pane, "-l", command]);
    await sleep(800);
    // Confirm our text landed in the input box before pressing Enter; otherwise clear it.
    const typed = readPane(request.pane)?.input ?? "";
    if (!typed.startsWith("/compact")) {
      log(`send: typed text did not appear (saw ${JSON.stringify(typed.slice(0, 60))}); retrying`);
      idlePolls = 0;
      continue;
    }
    tmux(["send-keys", "-t", request.pane, "Enter"]);
    log(`send: typed /compact into ${request.pane} for ${request.sessionId}`);
    rmSync(path, { force: true });
    return 0;
  }
  log(`send: ${request.pane} never became idle within ${SEND_TIMEOUT_MS / 60_000} min; gave up`);
  rmSync(path, { force: true });
  return 1;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "usage": return cmdUsage(rest);
    case "compact": return cmdCompact(rest);
    case "hook": return cmdHook();
    case "send": return cmdSend(rest);
    default:
      console.error("usage: claude-handoff usage [--session id] [--json] | compact \"<instruction>\""
        + " [--now] | hook | send <request>");
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    try { log(`error: ${msg}`); } catch { /* state dir unwritable: stderr only */ }
    console.error(`claude-handoff: ${msg}`);
    // A hook must never wedge the session: fail open.
    process.exitCode = process.argv[2] === "hook" ? 0 : 1;
  },
);
