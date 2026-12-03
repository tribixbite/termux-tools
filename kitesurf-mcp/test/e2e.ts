#!/usr/bin/env -S env -u BUN_BINARY_PATH bun
/**
 * End-to-end check: spawns src/server.ts over stdio, drives it with JSON-RPC through the MCP
 * client, and exercises every tool against example.com and a client-rendered app (TodoMVC React).
 * Screenshots go to $KITESURF_E2E_OUT (default ~/.local/share/kitesurf/screenshots/e2e).
 *
 *   env -u BUN_BINARY_PATH bun test/e2e.ts
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OUT = process.env.KITESURF_E2E_OUT ?? join(homedir(), ".local", "share", "kitesurf", "screenshots", "e2e");
const serverPath = join(import.meta.dir, "..", "src", "server.ts");

const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== "BUN_BINARY_PATH") env[key] = value;

const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: "inherit" });
const client = new Client({ name: "kitesurf-e2e", version: "0.1.0" });

let failures = 0;
/** Records one assertion. */
const check = (label: string, ok: boolean, detail = ""): void => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` - ${detail}` : ""}`);
};

/** Calls a tool, returns its first text block, and times it. */
const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean; ms: number; result: CallToolResult }> => {
  const t0 = performance.now();
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 })) as CallToolResult;
  const ms = Math.round(performance.now() - t0);
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  console.log(`  ${name} ${JSON.stringify(args).slice(0, 90)} -> ${ms} ms${result.isError ? " ERROR" : ""}`);
  return { text, isError: Boolean(result.isError), ms, result };
};

await client.connect(transport);
const { tools } = await client.listTools();
check("tools listed", tools.length >= 18, tools.map((t) => t.name).join(", "));

const started = await call("kitesurf_start");
check("engine healthy", !started.isError && JSON.parse(started.text).healthy === true);

// --- example.com -------------------------------------------------------------------------
const nav = await call("navigate", { url: "https://example.com/" });
check("navigate example.com", !nav.isError && JSON.parse(nav.text).title === "Example Domain", nav.text.replace(/\s+/g, " "));
const text = await call("get_page_text");
check("get_page_text", text.text.includes("This domain is for use in documentation examples"));
const outline = await call("read_page");
// example.com serves one <p> and builds the translations and the "Learn more" link with /s.js,
// so the link in the outline also proves that page scripts ran.
check("read_page outline has the script-built link", /link "Learn more" href=https:\/\/iana\.org\/\S+ \[ref=e\d+\]/.test(outline.text), outline.text.split("\n").slice(3, 8).join(" | "));
const shot = await call("screenshot", { path: join(OUT, "example.png") });
const shotInfo = JSON.parse(shot.text) as { path: string; width: number; height: number; bytes: number };
check("screenshot saved < 2000 px, < 4 MB", !shot.isError && shotInfo.width < 2000 && shotInfo.height < 2000 && statSync(shotInfo.path).size < 4_000_000, shot.text.replace(/\s+/g, " "));
const evaluated = await call("javascript", { expression: "({ title: document.title, paragraphs: document.querySelectorAll('p').length, ua: navigator.userAgent })" });
check("javascript evaluate", evaluated.text.includes('"title": "Example Domain"') && !evaluated.text.includes('"paragraphs": 1,'), evaluated.text.replace(/\s+/g, " "));
const found = await call("find", { query: "learn more" });
const linkRef = /\[ref=(e\d+)\]/.exec(found.text)?.[1];
check("find returns a ref", linkRef !== undefined, found.text);
if (linkRef) {
  const clicked = await call("click", { ref: linkRef });
  // A link click navigates; wait for the new document before reading it.
  await new Promise((r) => setTimeout(r, 4000));
  const after = await call("javascript", { expression: "location.href" });
  check("click ref follows the link", !clicked.isError && after.text.includes("iana.org"), `${clicked.text}; now ${after.text}`);
}
const back = await call("navigate", { url: "back" });
check("navigate back", !back.isError && back.text.includes("example.com"), back.text.replace(/\s+/g, " "));

// --- client-rendered app ---------------------------------------------------------------------
const tab = await call("tab_new", { url: "https://todomvc.com/examples/react/dist/" });
check("tab_new + navigate TodoMVC React", !tab.isError, tab.text.replace(/\s+/g, " "));
const appText = await call("get_page_text");
check("React rendered the app", /todos/i.test(appText.text), appText.text.slice(0, 160).replace(/\s+/g, " "));
const typed = await call("type", { selector: "input.new-todo", text: "Buy milk", submitKey: "Enter" });
await call("type", { selector: "input.new-todo", text: "Walk the dog", submitKey: "Enter" });
const items = await call("javascript", { expression: "[...document.querySelectorAll('.todo-list li')].map(li => li.textContent)" });
check("typing + Enter adds todos", !typed.isError && items.text.includes("Buy milk") && items.text.includes("Walk the dog"), items.text.replace(/\s+/g, " "));
const toggle = await call("click", { selector: ".todo-list li .toggle" });
const left = await call("javascript", { expression: "document.querySelector('.todo-count')?.textContent" });
check("click toggles a todo", !toggle.isError && left.text.includes("1 item"), left.text);
const interactive = await call("read_page", { filter: "interactive" });
check("read_page interactive", /checkbox .*\[ref=e\d+\]/.test(interactive.text), interactive.text.split("\n").slice(3, 9).join(" | "));
const appShot = await call("screenshot", { path: join(OUT, "todomvc.png"), fullPage: true });
check("full-page screenshot of the app", !appShot.isError, appShot.text.replace(/\s+/g, " "));
const consoleLog = await call("console_messages");
check("console_messages returns a list", !consoleLog.isError && consoleLog.text.trim().startsWith("["));

// --- tabs ------------------------------------------------------------------------------------------
const tabs = await call("tabs_list");
const tabList = JSON.parse(tabs.text) as { id: number; url: string; active: boolean }[];
check("tabs_list shows two tabs", tabList.length === 2, tabs.text.replace(/\s+/g, " "));
const closed = await call("tab_close", { tabId: tabList.find((t) => t.active)!.id });
const remaining = JSON.parse((await call("tabs_list")).text) as unknown[];
check("tab_close", !closed.isError && remaining.length === 1);

await client.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
