#!/usr/bin/env -S env -u BUN_BINARY_PATH bun
/**
 * kitesurf-mcp: an MCP server (stdio) that drives a local Kitesurf engine over CDP.
 *
 * Tools mirror the CFC bridge's browser tools where Kitesurf can support them. Each MCP server
 * process holds its own CDP connection, so several agents get independent tab sets on one engine.
 *
 * Environment:
 *   KITESURF_PORT                  engine port (default 8787)
 *   KITESURF_AUTOSTART             "0" to fail instead of starting the engine on first use
 *   KITESURF_NATIVE_EVAL           "0" to run CDP evaluation on boa, as Cloudflare does
 *   KITESURF_ALLOW_PRIVATE_NETWORK "1" to let public pages reach loopback/private addresses
 *   KITESURF_HOME                  runtime directory (default ~/.local/share/kitesurf)
 *   KITESURF_IDLE_STOP_MIN         minutes without a tool call before this server drops its
 *                                  connection and, when no session is active, stops the engine
 *                                  (default 10; 0 = never). See src/idle.ts.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { KitesurfBrowser } from "./browser.ts";
import { IdleMonitor, idleMsFromEnv } from "./idle.ts";
import { install, listInstalled, start, status, stop, type StartOptions } from "./runtime.ts";

const log = (line: string): void => {
  process.stderr.write(`[kitesurf-mcp] ${line}\n`);
};

const startOptions: StartOptions = {
  port: process.env.KITESURF_PORT ? Number(process.env.KITESURF_PORT) : undefined,
  nativeEval: process.env.KITESURF_NATIVE_EVAL !== "0",
  allowPrivateNetwork: process.env.KITESURF_ALLOW_PRIVATE_NETWORK === "1",
};
const browser = new KitesurfBrowser(startOptions, process.env.KITESURF_AUTOSTART !== "0", log);
const idle = new IdleMonitor(browser, idleMsFromEnv(), startOptions.port, log);
idle.start();

/**
 * Tail of the queue of tool calls. Calls run one at a time: a client that sends several in
 * parallel (navigate, then get_page_text) would otherwise read the page before it navigated.
 */
let queue: Promise<unknown> = Promise.resolve();

/** Runs `fn` after every earlier queued call has settled. */
const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = async (): Promise<T> => {
    idle.begin();
    try {
      return await fn();
    } finally {
      idle.end();
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
};

/**
 * Wraps a handler so calls are serialized and thrown errors become MCP tool errors instead of
 * protocol failures.
 */
const handle =
  <A>(fn: (args: A) => Promise<CallToolResult | string | object>) =>
  async (args: A): Promise<CallToolResult> => {
    try {
      const result = await serialized(() => fn(args));
      if (typeof result === "string") return { content: [{ type: "text", text: result }] };
      if ("content" in result) return result as CallToolResult;
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  };

const tabId = z.number().int().positive().optional().describe("Tab id from tabs_list; default the active tab");
const ref = z.string().optional().describe("Element ref (e.g. e12) from read_page or find");

const server = new McpServer(
  { name: "kitesurf", version: "0.1.0" },
  {
    instructions:
      "Headless Kitesurf browser engine (Blitz/Stylo/Boa on workerd) running locally on this device. " +
      "No phone UI, no foreground needed, no logged-in sessions, cookies last only for this server's " +
      "connection. Rendering and JS fidelity are partial: verify with get_page_text or screenshot. " +
      "Typical flow: navigate -> get_page_text or read_page -> click/type by ref -> screenshot (view the PNG with Read).",
  },
);

server.registerTool(
  "kitesurf_status",
  {
    description: "Report whether the Kitesurf engine is running, its version, pid, port, install and log paths.",
    inputSchema: {},
  },
  handle(async () => ({ ...(await status(startOptions.port)), installed: listInstalled() })),
);

server.registerTool(
  "kitesurf_start",
  {
    description:
      "Start the local Kitesurf engine if it is not running (installs it first if needed: ~50 MB engine " +
      "bundle from ghcr.io/cloudflare/kitesurf plus a no-tcmalloc workerd). Other tools auto-start it too.",
    inputSchema: {
      port: z.number().int().optional().describe("Port (default 8787)"),
      nativeEval: z.boolean().optional().describe("Run evaluation on V8 (default true); false uses boa like Cloudflare"),
      allowPrivateNetwork: z.boolean().optional().describe("Let public pages reach private addresses (default false)"),
    },
  },
  handle(async (args: { port?: number; nativeEval?: boolean; allowPrivateNetwork?: boolean }) =>
    start({ ...startOptions, ...Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)) }, log),
  ),
);

server.registerTool(
  "kitesurf_stop",
  {
    description: "Stop the Kitesurf engine process. Every connected client (other agents too) loses its tabs.",
    inputSchema: {},
  },
  handle(async () => {
    await browser.disconnect();
    return stop(startOptions.port);
  }),
);

server.registerTool(
  "kitesurf_install",
  {
    description: "Install or update the engine bundle from an image tag (default latest) and a matching workerd.",
    inputSchema: { tag: z.string().optional().describe("ghcr.io/cloudflare/kitesurf tag, e.g. latest or 2026.11.15") },
  },
  handle(async (args: { tag?: string }) => install(args.tag ?? "latest", log)),
);

server.registerTool(
  "navigate",
  {
    description:
      "Navigate a tab (default: active tab; one is created if none) to a URL, or 'back' / 'forward' / 'reload'. " +
      "Returns final URL, title and HTTP status.",
    inputSchema: {
      url: z.string().describe("URL (https:// assumed when no scheme) or back / forward / reload"),
      tabId,
      waitUntil: z.enum(["load", "domcontentloaded", "networkidle0", "networkidle2"]).optional().describe("Default load"),
      timeoutMs: z.number().int().positive().optional().describe("Default 45000"),
    },
  },
  handle(async (args: { url: string; tabId?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2"; timeoutMs?: number }) =>
    browser.navigate(args.url, args),
  ),
);

server.registerTool(
  "get_page_text",
  {
    description: "Return the page's rendered text (document.body.innerText) with its URL and title.",
    inputSchema: { tabId, maxChars: z.number().int().positive().optional().describe("Default 50000") },
  },
  handle(async (args: { tabId?: number; maxChars?: number }) => {
    const page = await browser.getText(args.tabId, args.maxChars);
    return `URL: ${page.url}\nTitle: ${page.title}\n\n${page.text}${page.truncated ? "\n[truncated]" : ""}`;
  }),
);

server.registerTool(
  "read_page",
  {
    description:
      "Return an indented outline of the page (landmarks, headings, links, buttons, inputs, text) where each " +
      "element has a ref (e.g. [ref=e12]) usable by click, type and scroll.",
    inputSchema: {
      tabId,
      filter: z.enum(["all", "interactive"]).optional().describe("interactive = only actionable elements"),
      maxDepth: z.number().int().positive().optional(),
      maxChars: z.number().int().positive().optional().describe("Default 30000"),
    },
  },
  handle(async (args: { tabId?: number; filter?: "all" | "interactive"; maxDepth?: number; maxChars?: number }) => {
    const page = await browser.readPage(args.tabId, args);
    return `URL: ${page.url}\nTitle: ${page.title}\n\n${page.outline}${page.truncated ? "\n[truncated]" : ""}`;
  }),
);

server.registerTool(
  "find",
  {
    description: "Find up to 50 visible elements whose text, label, placeholder, title, alt, name or id contains the query (case-insensitive). Returns refs.",
    inputSchema: { query: z.string(), tabId },
  },
  handle(async (args: { query: string; tabId?: number }) => (await browser.find(args.query, args.tabId)) || "no matches"),
);

server.registerTool(
  "click",
  {
    description: "Click an element by CSS selector or ref, or click viewport coordinates x,y.",
    inputSchema: {
      selector: z.string().optional(),
      ref,
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(["left", "right", "middle"]).optional(),
      clickCount: z.number().int().positive().optional().describe("2 for a double click"),
      tabId,
    },
  },
  handle(async (args: { selector?: string; ref?: string; x?: number; y?: number; button?: "left" | "right" | "middle"; clickCount?: number; tabId?: number }) =>
    browser.click(args),
  ),
);

server.registerTool(
  "type",
  {
    description: "Type text with key events. With selector or ref the element is clicked first; clear empties it; submitKey (e.g. Enter) is pressed after.",
    inputSchema: {
      text: z.string(),
      selector: z.string().optional(),
      ref,
      clear: z.boolean().optional(),
      submitKey: z.string().optional(),
      tabId,
    },
  },
  handle(async (args: { text: string; selector?: string; ref?: string; clear?: boolean; submitKey?: string; tabId?: number }) =>
    browser.type(args),
  ),
);

server.registerTool(
  "press_key",
  {
    description: "Press a key or chord, e.g. Enter, Tab, Escape, ArrowDown, Control+a.",
    inputSchema: { keys: z.string(), tabId },
  },
  handle(async (args: { keys: string; tabId?: number }) => {
    await browser.press(args.keys, args.tabId);
    return `pressed ${args.keys}`;
  }),
);

server.registerTool(
  "scroll",
  {
    description: "Scroll by a wheel delta in CSS px (deltaY > 0 scrolls down), or scroll a ref into view. Returns the new scroll offsets.",
    inputSchema: { deltaX: z.number().optional(), deltaY: z.number().optional(), ref, tabId },
  },
  handle(async (args: { deltaX?: number; deltaY?: number; ref?: string; tabId?: number }) => browser.scroll(args)),
);

server.registerTool(
  "javascript",
  {
    description:
      "Evaluate a JavaScript expression in the page and return its JSON value (promises are awaited). " +
      "Use an IIFE for statements: (() => { ...; return x })().",
    inputSchema: { expression: z.string(), tabId },
  },
  handle(async (args: { expression: string; tabId?: number }) => {
    const value = await browser.evaluate(args.expression, args.tabId);
    return value === undefined ? "undefined" : JSON.stringify(value, null, 2);
  }),
);

server.registerTool(
  "screenshot",
  {
    description:
      "Save a screenshot (PNG, or JPEG if PNG > 4 MB) of the viewport or full page; sides are kept < 2000 px " +
      "(full-page captures are cut at 1999 px). Returns the file path; view it with the Read tool, or set inline.",
    inputSchema: {
      path: z.string().optional().describe("Output path; relative paths go under ~/.local/share/kitesurf/screenshots"),
      fullPage: z.boolean().optional(),
      format: z.enum(["png", "jpeg"]).optional(),
      quality: z.number().int().min(1).max(100).optional().describe("JPEG quality"),
      inline: z.boolean().optional().describe("Also return the image in the tool result (costs context)"),
      tabId,
    },
  },
  handle(async (args: { path?: string; fullPage?: boolean; format?: "png" | "jpeg"; quality?: number; inline?: boolean; tabId?: number }) => {
    const shot = await browser.screenshot(args);
    const summary = {
      path: shot.path,
      format: shot.format,
      width: shot.width,
      height: shot.height,
      bytes: shot.bytes,
      truncated: shot.truncated,
    };
    const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(summary, null, 2) }];
    if (args.inline) {
      content.push({ type: "image", data: shot.data.toString("base64"), mimeType: `image/${shot.format}` });
    }
    return { content };
  }),
);

server.registerTool(
  "set_viewport",
  {
    description: "Set the viewport size in CSS px (each side 1..1999). The default is the engine's 1280x720.",
    inputSchema: { width: z.number().int().positive(), height: z.number().int().positive(), tabId },
  },
  handle(async (args: { width: number; height: number; tabId?: number }) => browser.setViewport(args.width, args.height, args.tabId)),
);

server.registerTool(
  "console_messages",
  {
    description: "Return console messages and uncaught page errors captured for a tab (last 200).",
    inputSchema: { tabId, clear: z.boolean().optional() },
  },
  handle(async (args: { tabId?: number; clear?: boolean }) => browser.consoleMessages(args.tabId, args.clear)),
);

server.registerTool(
  "tabs_list",
  { description: "List this session's tabs with id, URL, title and which is active.", inputSchema: {} },
  handle(async () => browser.listTabs()),
);

server.registerTool(
  "tab_new",
  {
    description: "Open a new tab (optionally at a URL) and make it active. Returns its id.",
    inputSchema: { url: z.string().optional() },
  },
  handle(async (args: { url?: string }) => ({ tabId: await browser.newTab(args.url) })),
);

server.registerTool(
  "tab_select",
  { description: "Make a tab the default for later calls.", inputSchema: { tabId: z.number().int().positive() } },
  handle(async (args: { tabId: number }) => {
    await browser.selectTab(args.tabId);
    return `active tab ${args.tabId}`;
  }),
);

server.registerTool(
  "tab_close",
  { description: "Close a tab.", inputSchema: { tabId: z.number().int().positive() } },
  handle(async (args: { tabId: number }) => {
    await browser.closeTab(args.tabId);
    return `closed tab ${args.tabId}`;
  }),
);

const shutdown = async (): Promise<void> => {
  idle.release();
  await browser.disconnect().catch(() => {});
  process.exit(0);
};
process.stdin.on("end", () => void shutdown());
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await server.connect(new StdioServerTransport());
log("ready on stdio");
