#!/usr/bin/env -S env -u BUN_BINARY_PATH bun
/**
 * Fidelity probe: loads each URL in its own tab, then reports load time, HTTP status, text length,
 * element count, console errors and a full-page screenshot path. Use it to judge whether a site
 * works on Kitesurf before pointing an agent at it.
 *
 *   env -u BUN_BINARY_PATH bun test/fidelity.ts https://news.ycombinator.com/ https://en.wikipedia.org/wiki/Kite
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { KitesurfBrowser } from "../src/browser.ts";

const urls = process.argv.slice(2);
if (urls.length === 0) {
  console.error("usage: fidelity.ts <url> [url...]");
  process.exit(2);
}
const out = process.env.KITESURF_E2E_OUT ?? join(homedir(), ".local", "share", "kitesurf", "screenshots", "fidelity");
const browser = new KitesurfBrowser({}, true, (line) => console.error(`[kitesurf] ${line}`));

for (const [index, url] of urls.entries()) {
  const t0 = performance.now();
  try {
    const tabId = await browser.newTab();
    const nav = await browser.navigate(url, { tabId, timeoutMs: 60_000 });
    const loadMs = Math.round(performance.now() - t0);
    const { text } = await browser.getText(tabId, 1_000_000);
    const elements = await browser.evaluate("document.querySelectorAll('*').length", tabId);
    const host = new URL(nav.url).hostname.replace(/[^a-z0-9.-]/gi, "_");
    const shot = await browser.screenshot({ tabId, fullPage: true, path: join(out, `${index}-${host}.png`) });
    const errors = (await browser.consoleMessages(tabId)).filter((m) => m.type === "error" || m.type === "pageerror");
    console.log(
      JSON.stringify({
        url: nav.url,
        status: nav.status,
        title: nav.title,
        loadMs,
        textChars: text.length,
        elements,
        screenshot: `${shot.path} ${shot.width}x${shot.height}${shot.truncated ? " (cut)" : ""} ${shot.bytes} B`,
        consoleErrors: errors.slice(0, 5).map((e) => e.text.slice(0, 160)),
      }),
    );
    await browser.closeTab(tabId);
  } catch (error) {
    console.log(JSON.stringify({ url, error: error instanceof Error ? error.message : String(error), ms: Math.round(performance.now() - t0) }));
  }
}
await browser.disconnect();
