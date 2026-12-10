#!/usr/bin/env -S env -u BUN_BINARY_PATH bun
/**
 * Idle shutdown check (src/idle.ts) with a 6 s idle period on a separate port, so it never
 * touches an engine other sessions use:
 *   1. server B uses the engine and keeps calling; server A, which never used it, must not stop it;
 *   2. once B stops calling, the engine stops within the idle period plus one check, B's
 *      connection is dropped and its lease removed;
 *   3. B's next call starts the engine again (autostart);
 *   4. a server that exits removes its lease.
 *
 *   env -u BUN_BINARY_PATH bun test/idle.ts
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { kitesurfHome, livePid, stop } from "../src/runtime.ts";

const PORT = 8799;
const IDLE_MIN = "0.1"; // 6 s; checks every 3 s
const serverPath = join(import.meta.dir, "..", "src", "server.ts");
const leaseDir = join(kitesurfHome(), "run", `clients-${PORT}`);

const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== "BUN_BINARY_PATH") env[key] = value;
Object.assign(env, { KITESURF_PORT: String(PORT), KITESURF_IDLE_STOP_MIN: IDLE_MIN });

let failures = 0;
const check = (label: string, ok: boolean, detail = ""): void => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` - ${detail}` : ""}`);
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Starts one MCP server over stdio and returns a client plus its pid. */
const connect = async (name: string): Promise<{ client: Client; transport: StdioClientTransport }> => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: "inherit" });
  const client = new Client({ name, version: "0.1.0" });
  await client.connect(transport);
  return { client, transport };
};
const call = async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => {
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 })) as CallToolResult;
  const first = result.content[0];
  return `${result.isError ? "ERROR " : ""}${first?.type === "text" ? first.text : ""}`;
};
const leases = (): string[] => (existsSync(leaseDir) ? readdirSync(leaseDir) : []);

await stop(PORT); // a leftover from an earlier run
const a = await connect("idle-a");
const b = await connect("idle-b");

const nav = await call(b.client, "navigate", { url: "https://example.com/" });
check("B navigates (engine autostarts)", nav.includes("Example Domain"), nav.slice(0, 120));
const pid = livePid(PORT);
check("engine running", pid !== null, `pid ${pid}`);

// Phase 1: B keeps calling every 2 s for 14 s (> 2 idle periods); A is idle the whole time.
for (let i = 0; i < 7; i++) {
  await sleep(2_000);
  await call(b.client, "javascript", { expression: "document.title" });
}
check("engine survives while B is active and A is idle", livePid(PORT) === pid, `pid now ${livePid(PORT)}`);
check("only B holds a lease", leases().length === 1, leases().join(","));

// Phase 2: nobody calls. Idle 6 s, but the engine's pid file must also be 6 s old; checks run
// every 3 s, so allow 6 + 3 + margin.
let stoppedAfter = -1;
for (let waited = 0; waited <= 20_000; waited += 500) {
  if (livePid(PORT) === null) {
    stoppedAfter = waited;
    break;
  }
  await sleep(500);
}
check("engine stopped after idling", stoppedAfter >= 0, `${stoppedAfter} ms after the last call`);
await sleep(3_500); // let B's own check drop its lease
check("B's lease removed after its idle disconnect", leases().length === 0, leases().join(","));

// Phase 3: the next call starts the engine again.
const again = await call(b.client, "navigate", { url: "https://example.com/" });
check("B's next call autostarts the engine", again.includes("Example Domain") && livePid(PORT) !== null, again.slice(0, 120));

// Phase 4: exit removes the lease.
await b.client.close();
await sleep(1_000);
check("lease removed when B exits", leases().length === 0, leases().join(","));
await a.client.close();
await stop(PORT);

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
