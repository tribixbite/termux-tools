#!/usr/bin/env bun
/**
 * leakscan — enumerate where a paid digital design (3D model, pattern, font…) is archived,
 * redistributed or exposed, WITHOUT downloading the files themselves.
 *
 * Every command reads only public metadata: Telegram post HTML (dates, captions, attachment
 * names and sizes), Wayback CDX rows, and HTTP status/headers of storage hosts.
 *
 * Run `env -u BUN_BINARY_PATH bun leakscan.ts help` for usage. All commands print TSV to stdout
 * and progress/notes to stderr, so output can be redirected and searched with rg.
 */

const UA = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36" };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.error(...a);

/** Decode the few HTML entities Telegram uses in captions and file names. */
export function unescapeHtml(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** fetch() with retries on network errors, 429 and 5xx; per-request timeout. */
async function fetchRetry(url: string, init: RequestInit = {}, tries = 5, timeoutMs = 60000): Promise<Response> {
  let last: unknown;
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(url, { ...init, headers: { ...UA, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 429 || r.status >= 500) { await r.body?.cancel(); await sleep(4000 * (a + 1)); continue; }
      return r;
    } catch (e) { last = e; await sleep(3000 * (a + 1)); }
  }
  throw new Error(`fetch failed after ${tries} tries: ${url} (${String(last)})`);
}

// ───────────────────────────── Telegram ─────────────────────────────

/** One Telegram message as visible to an anonymous web visitor. */
export type TgPost = {
  id: number;
  /** false = no such message (deleted, never existed, or beyond the end). */
  exists: boolean;
  /** true = channel has "restrict saving content": the embed hides caption and files. */
  protected: boolean;
  date: string;
  views: string;
  files: string[];
  /** The message's own caption/text. */
  text: string;
  /** For replies: link to the message replied to, and its quoted text (e.g. the original request). */
  replyTo: string;
  replyText: string;
};

/** Strip tags/entities from a captured HTML text block. */
const cleanText = (s: string | undefined): string =>
  unescapeHtml((s ?? "").replace(/<br\s*\/?>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** Parse the shared message markup used by both t.me/s/ pages and ?embed=1 widgets. */
function parseTgMessage(h: string, id: number): TgPost {
  const date = h.match(/datetime="([^"]+)"/)?.[1] ?? "";
  const files = [...h.matchAll(/tgme_widget_message_document_title[^>]*>([^<]+)<[\s\S]*?tgme_widget_message_document_extra[^>]*>([^<]+)</g)]
    .map((m) => `${unescapeHtml(m[1].trim())} (${m[2].trim()})`);
  // A reply carries the QUOTED message in `js-message_reply_text` before the real caption in
  // `js-message_text`; reading the first text block would attribute the request to the uploader.
  const text = cleanText(h.match(/tgme_widget_message_text js-message_text[^>]*>([\s\S]*?)<\/div>/)?.[1]);
  const replyText = cleanText(h.match(/js-message_reply_text[^>]*>([\s\S]*?)<\/div>/)?.[1]);
  const replyTo = h.match(/tgme_widget_message_reply[^"]*" href="([^"]+)"/)?.[1] ?? "";
  const views = h.match(/tgme_widget_message_views">([^<]+)/)?.[1] ?? "";
  return {
    id, date, views, files, text, replyTo, replyText,
    exists: date !== "" && !/tgme_widget_message_error/.test(h),
    protected: /message_media_not_supported_label">Please open Telegram/.test(h),
  };
}

/** Read one message through the embed widget. Works even when the channel's web preview is off. */
export async function tgPost(ch: string, id: number): Promise<TgPost> {
  try {
    const r = await fetchRetry(`https://t.me/${ch}/${id}?embed=1&mode=tme`, {}, 5, 30000);
    return parseTgMessage(await r.text(), id);
  } catch {
    return { id, exists: false, protected: false, date: "", views: "", files: [], text: "fetch failed", replyTo: "", replyText: "" };
  }
}

/** What an anonymous visitor can see about a channel, and therefore which method to use. */
export type TgInfo = { ch: string; exists: boolean; title: string; members: string; preview: boolean; previewPosts: number; lastDate: string };

export async function tgInfo(ch: string): Promise<TgInfo> {
  const r = await fetchRetry(`https://t.me/s/${ch}`);
  const h = await r.text();
  // t.me/s/<ch> redirects to t.me/<ch> when the web preview is disabled (or the name is not a channel).
  const preview = new URL(r.url).pathname.startsWith("/s/");
  const posts = h.split("tgme_widget_message_wrap").length - 1;
  let members = h.match(/counter_value">([^<]+)<\/span>\s*<span class="counter_type">(?:subscribers|members)/)?.[1] ?? "";
  if (!members) members = h.match(/tgme_page_extra">([^<]+)/)?.[1]?.trim() ?? "";
  const title = unescapeHtml(h.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? "");
  return {
    ch, preview, previewPosts: posts, members, title,
    exists: !/<title>Telegram: Contact @/.test(h) || members !== "",
    lastDate: [...h.matchAll(/datetime="([^"]+)"/g)].map((m) => m[1].slice(0, 10)).at(-1) ?? "",
  };
}

/** Search a channel's web preview (t.me/s/<ch>?q=). Only meaningful when tgInfo().preview is true. */
export async function tgSearch(ch: string, q: string): Promise<TgPost[]> {
  const r = await fetchRetry(`https://t.me/s/${ch}?q=${encodeURIComponent(q)}`);
  if (!new URL(r.url).pathname.startsWith("/s/")) throw new Error(`${ch}: web preview disabled; 0 results would mean nothing — use tg-max/tg-scan`);
  const h = await r.text();
  return h.split('class="tgme_widget_message_wrap').slice(1).map((p) => {
    const link = p.match(/data-post="[^/]+\/(\d+)"/)?.[1] ?? "0";
    return parseTgMessage(p, Number(link));
  });
}

/** Width of the window one probe samples. Groups have runs of deleted ids, so probing a single
 *  id (or a few consecutive ones) mistakes a gap for the end of the channel. */
const PROBE_WINDOW = 4096;
const PROBE_SAMPLES = 32;

/** True if any of `samples` ids spread across [id, id+width) exists. */
async function windowHasPosts(ch: string, id: number, width = PROBE_WINDOW, samples = PROBE_SAMPLES): Promise<boolean> {
  const n = Math.min(samples, width);
  const stride = width / n;
  const ps = await Promise.all(Array.from({ length: n }, (_, i) => tgPost(ch, id + Math.floor(i * stride + ((i * 37) % stride)))));
  return ps.some((p) => p.exists);
}

/** Binary search for the last window of `width` that has posts, given window(lo) has posts and window(hi) has none. */
async function narrow(ch: string, lo: number, hi: number, width: number): Promise<[number, number]> {
  while (hi - lo > width) {
    const mid = Math.floor((lo + hi) / 2);
    if (await windowHasPosts(ch, mid, width)) lo = mid; else hi = mid;
  }
  return [lo, hi];
}

/**
 * Find the newest message id (~15–40 s). Gallops forward in sampled 4096-id windows until one is
 * empty (a sampled window, not a single id, so deleted runs don't end the search), binary-searches
 * on those windows, then refines with 512- and 64-id windows and reads the final 128 ids directly.
 * Verified on t.me/STLforestGroup (deleted runs stopped naive searches at 2023-06 and 2026-06).
 */
export async function tgMax(ch: string, start = 1): Promise<{ id: number; date: string }> {
  let lo = start;
  for (let i = 0; i < 64 && !(await windowHasPosts(ch, lo)); i++) lo += PROBE_WINDOW; // start may sit in a gap
  let step = PROBE_WINDOW;
  while (await windowHasPosts(ch, lo + step)) { lo += step; step *= 2; log(`# ${ch} gallop: posts at >= ${lo}`); }
  let hi = lo + step + PROBE_WINDOW;
  [lo, hi] = await narrow(ch, lo, hi, PROBE_WINDOW);
  hi += PROBE_WINDOW; // the max lies in [lo, hi + window)
  for (const w of [512, 64]) [lo, hi] = await narrow(ch, lo, hi, w);
  const ids = Array.from({ length: hi - lo + 64 }, (_, i) => lo + i);
  const ps = await Promise.all(ids.map((id) => tgPost(ch, id)));
  const best = ps.filter((p) => p.exists).at(-1);
  return best ? { id: best.id, date: best.date } : { id: lo, date: "" };
}

/** Find the first message id on/after a date (YYYY-MM-DD) between lo and hi, by binary search on dates. */
export async function tgIdForDate(ch: string, date: string, lo: number, hi: number): Promise<number> {
  const dateAt = async (id: number): Promise<string> => {
    for (let k = 0; k < 60; k++) { const p = await tgPost(ch, id + k); if (p.exists) return p.date.slice(0, 10); }
    return "9999";
  };
  while (hi - lo > 50) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await dateAt(mid)) < date) lo = mid; else hi = mid;
  }
  return lo;
}

/** Scan every id in [from, to] with a worker pool; yields existing messages in completion order. */
export async function tgScan(ch: string, from: number, to: number, conc: number, onPost: (p: TgPost) => void): Promise<{ seen: number; withFiles: number; protectedCount: number }> {
  let next = from, seen = 0, withFiles = 0, protectedCount = 0, done = 0;
  const total = to - from + 1;
  const worker = async () => {
    while (next <= to) {
      const id = next++;
      const p = await tgPost(ch, id);
      if (++done % 2000 === 0) log(`# ${ch} ${done}/${total} ids, ${seen} messages`);
      if (!p.exists) continue;
      seen++; if (p.files.length) withFiles++; if (p.protected) protectedCount++;
      onPost(p);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  return { seen, withFiles, protectedCount };
}

/** TSV columns: date, link, views, PROTECTED flag, files, own text, reply-to link, quoted reply text. */
const tsvPost = (ch: string, p: TgPost) =>
  [p.date.slice(0, 10), `https://t.me/${ch}/${p.id}`, p.views, p.protected ? "PROTECTED" : "", p.files.join(" | "),
    p.text.slice(0, 300), p.replyTo, p.replyText.slice(0, 200)].join("\t");

// ───────────────────────────── Wayback ─────────────────────────────

export type CdxRow = { ts: string; url: string; status: string; mime: string; length: string };

/** Wayback CDX prefix query. status "402"/"403" on a page usually = site refused the crawler, not a paywall. */
export async function cdx(prefix: string, limit = 10000): Promise<CdxRow[]> {
  const u = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(prefix)}&matchType=prefix&output=json&fl=timestamp,original,statuscode,mimetype,length&limit=${limit}`;
  for (let a = 0; a < 5; a++) {
    try {
      const r = await fetchRetry(u, {}, 3, 120000);
      const t = await r.text();
      if (t.startsWith("[")) return (JSON.parse(t) as string[][]).slice(1).map(([ts, url, status, mime, length]) => ({ ts, url, status, mime, length }));
      if (t.trim() === "") return [];
    } catch { /* retried below */ }
    await sleep(8000);
  }
  throw new Error(`CDX failed for ${prefix}`);
}

/** Raw capture bytes (id_ suffix = original response, no Wayback toolbar). */
export async function wbGet(ts: string, url: string): Promise<{ status: number; body: Uint8Array }> {
  const r = await fetchRetry(`https://web.archive.org/web/${ts}id_/${url}`, { redirect: "follow" }, 5, 90000);
  return { status: r.status, body: new Uint8Array(await r.arrayBuffer()) };
}

// ───────────────────────────── Storage ─────────────────────────────

/**
 * Probe whether a storage URL allows anonymous LISTING. Records status, storage-related headers
 * and the first 300 bytes of an XML/JSON listing response; never fetches object bodies.
 */
export async function bucketProbe(url: string): Promise<string> {
  const r = await fetch(url, { headers: UA, redirect: "manual", signal: AbortSignal.timeout(30000) });
  const hdr = Object.fromEntries([...r.headers.entries()].filter(([k]) => /server|content-type|content-length|x-amz|x-goog|via|x-cache|location/.test(k)));
  const ct = r.headers.get("content-type") ?? "";
  const body = /xml|json|text/.test(ct) ? (await r.text()).slice(0, 300).replace(/\s+/g, " ") : (await r.body?.cancel(), "");
  const verdict = /<ListBucketResult|"items"\s*:|"kind"\s*:\s*"storage#objects"/.test(body) ? "LISTABLE" : r.status === 200 ? "200 (check body)" : "not listable";
  return [url, r.status, verdict, JSON.stringify(hdr), body].join("\t");
}

// ───────────────────────────── CLI ─────────────────────────────

const HELP = `leakscan <command> …   (TSV on stdout, progress on stderr; nothing is downloaded)

  tg-info  <ch> [ch…]                 preview on/off, members, last post — run FIRST
  tg-search <ch> <query> [query…]     web-preview search (refuses if preview is off)
  tg-max   <ch> [startId]             newest message id (gap-tolerant)
  tg-date  <ch> <YYYY-MM-DD> <lo> <hi> first id on/after a date
  tg-scan  <ch> <from> <to> [conc=16] every message in range (redirect to a .tsv, then rg it)
  tg-post  <ch> <id> [id…]            single messages
  cdx      <urlprefix> [regex]        Wayback captures (status 402/403 = crawler refused)
  wb-get   <ts> <url> <outfile>       raw capture bytes of an HTML/JSON page
  bucket   <url> [url…]               anonymous-listing probe for S3/GCS/CDN hosts
`;

async function main(argv: string[]): Promise<void> {
  const [cmd, ...a] = argv;
  switch (cmd) {
    case "tg-info":
      console.log("channel\texists\tpreview\tpreview_posts\tmembers\tlast_date\ttitle");
      for (const ch of a) { const i = await tgInfo(ch); console.log([i.ch, i.exists, i.preview, i.previewPosts, i.members, i.lastDate, i.title].join("\t")); }
      break;
    case "tg-search": {
      const [ch, ...qs] = a;
      for (const q of qs) { const ps = await tgSearch(ch, q); log(`# ${ch} q=${q}: ${ps.length}`); for (const p of ps) console.log(tsvPost(ch, p)); }
      break;
    }
    case "tg-max": { const m = await tgMax(a[0], Number(a[1] ?? 1)); console.log(`${a[0]}\t${m.id}\t${m.date}`); break; }
    case "tg-date": console.log(await tgIdForDate(a[0], a[1], Number(a[2]), Number(a[3]))); break;
    case "tg-post": for (const id of a.slice(1)) console.log(tsvPost(a[0], await tgPost(a[0], Number(id)))); break;
    case "tg-scan": {
      const [ch, from, to, conc = "16"] = a;
      const s = await tgScan(ch, Number(from), Number(to), Number(conc), (p) => console.log(tsvPost(ch, p)));
      log(`# ${ch} ${from}-${to}: ${s.seen} messages, ${s.withFiles} with files, ${s.protectedCount} protected`);
      if (s.seen && s.protectedCount === s.seen) log(`# ALL messages protected: captions/files are invisible on the web — result is UNVERIFIED, not clean`);
      break;
    }
    case "cdx": {
      const rx = a[1] ? new RegExp(a[1], "i") : null;
      const rows = await cdx(a[0]);
      log(`# ${a[0]}: ${rows.length} captures`);
      for (const r of rows) if (!rx || rx.test(decodeURIComponent(r.url))) console.log([r.ts, r.status, r.mime, r.length, r.url].join("\t"));
      break;
    }
    case "wb-get": { const g = await wbGet(a[0], a[1]); await Bun.write(a[2], g.body); console.log(`${a[2]}\t${g.status}\t${g.body.byteLength}`); break; }
    case "bucket": for (const u of a) console.log(await bucketProbe(u)); break;
    default: console.log(HELP);
  }
}

if (import.meta.main) await main(process.argv.slice(2));
