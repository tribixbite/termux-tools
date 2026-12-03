#!/usr/bin/env bun
/**
 * cdp-eval — open a URL in a NEW tab of a real browser over the Chrome DevTools Protocol, wait,
 * evaluate a JS expression from a file, print the (string or JSON) result, then close the tab.
 *
 * For sites that block scripted fetches but load in a real browser: Reddit .json, Etsy search,
 * archive.ph, Cloudflare-gated MakerWorld China (wait >= 35000 ms), Instagram meta tags.
 *
 * Phone setup (Edge Canary on this box):  adb -s 127.0.0.1:5555 forward tcp:9238 localabstract:chrome_devtools_remote
 * Undo afterwards:                         adb -s 127.0.0.1:5555 forward --remove tcp:9238
 * The phone must be unlocked; Page.bringToFront foregrounds Edge (Android freezes hidden renderers).
 *
 * Usage: env -u BUN_BINARY_PATH bun cdp-eval.ts <url> <jsfile> [waitMs=8000] [port=9238]
 */

export {}; // module scope, so top-level await type-checks

type CdpMsg ={ id?: number; result?: Record<string, any>; error?: { message: string } };

const [url, jsFile, waitMs = "8000", port = "9238"] = process.argv.slice(2);
if (!url || !jsFile) { console.log("usage: cdp-eval.ts <url> <jsfile> [waitMs] [port]"); process.exit(1); }

const ver = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let nextId = 0;
const pending = new Map<number, (m: CdpMsg) => void>();
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data)) as CdpMsg;
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
};
await new Promise<void>((r) => { ws.onopen = () => r(); });

/** Send one CDP command (optionally to a flattened target session) and await its reply. */
const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
  new Promise<CdpMsg>((res) => {
    const id = ++nextId;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const targetId = (await send("Target.createTarget", { url })).result!.targetId as string;
const sessionId = (await send("Target.attachToTarget", { targetId, flatten: true })).result!.sessionId as string;
await send("Page.bringToFront", {}, sessionId);
await Bun.sleep(Number(waitMs));
const expression = await Bun.file(jsFile).text();
// Every evaluate gets its own timeout: hidden/frozen tabs never answer awaitPromise evaluations.
const r = await Promise.race([
  send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId),
  Bun.sleep(90000).then((): CdpMsg => ({ error: { message: "evaluate timed out (tab frozen or page hung)" } })),
]);
const value = r.result?.result?.value;
console.log(typeof value === "string" ? value : JSON.stringify(r.error ?? r.result).slice(0, 5000));
await send("Target.closeTarget", { targetId });
ws.close();
process.exit(0);
