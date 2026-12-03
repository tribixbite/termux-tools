---
name: enumerating-design-leaks
description: Use when asked whether a paid digital design (3D-print model, STL/3MF, pattern, font, asset pack) was ever free, is archived, leaked, pirated, re-sold or redistributed — e.g. "is X on Telegram", "check wayback for when it was free", "find copies of these models", "public S3 bucket", or a Telegram/archive search returns 0 results.
---

# Enumerating design leaks

## Overview
Find every place a paid design's **files, photos, name or text** appear, using only public
metadata. **Listing only: never download, buy or unlock the files.** The core lesson: the first
pass of a real investigation checked only model sites and archives, reported "no unpaid copies",
and was wrong — the files were on public Telegram channels. **"Not visible to me" is UNVERIFIED,
never "clean".**

## Rules
- **Exact copies only** unless the user asks for lookalikes: same file name/size, same photo, same name/text. Lookalike designs are a different question; don't drift into it.
- Count distinct files, not posts (reposts inflate counts). Record date, link, file name, size.
- Every channel/site gets an outcome: found / none / **unverified (why)**.
- Don't post, request, join private groups, or log in to piracy venues. Captchas/logins = stop and record.

## Order of sweep (each line: what to check → tool)
1. **Official sources + gating** (designer's model pages, store APIs, Patreon) → build the canonical list: title, file name, size, release date. Sizes are the fingerprint for later matching.
2. **"Was it ever free"** → `leakscan cdx <prefix>` + `wb-get` the captures; compare release dates with the earliest paid capture; state the unarchived window.
3. **Piracy redistribution — do NOT skip**: Telegram (below), Patreon-leak archives (kemono), r/Piracy threads naming venues, Scribd, GitHub.
4. **Marketplaces selling copies**: Etsy digital listings, Amazon/Walmart/eBay/Taobao/AliExpress (photo copies, name use).
5. **Storage exposure** → `leakscan bucket` on every image/CDN host seen (listing only).
6. **IP context**: trademark filings (WIPO Global Brand DB via Firecrawl Alexandria), licence/approved-seller registries.

## Telegram workflow (`leakscan.ts`)
```
L="env -u BUN_BINARY_PATH bun ~/.claude/skills/enumerating-design-leaks/leakscan.ts"
$L tg-info ChanA ChanB            # 1. ALWAYS first: preview on/off, members
$L tg-search ChanA "title" …      # 2a. preview=true: search (refuses otherwise)
$L tg-max ChanB 1                 # 2b. preview off: newest id (~10 s) …
$L tg-post ChanB <max> <max-50>   #     … then probe: PROTECTED on all → stop, UNVERIFIED
$L tg-date ChanB 2025-11-01 1 <max>   # 3. start id (approximate, ±50: pad the range)
$L tg-scan ChanB <from> <max> 16 > g.tsv 2> g.err   # 4. background it; never pipe to head/tail
rg -i 'title1|title2|designer|store-domain' g.tsv   # 5. match
```
- Preview off makes `t.me/s/<ch>?q=` return **0 for everything** — meaningless.
- Embeds (`t.me/<ch>/<id>?embed=1`) show file names/sizes unless the channel is **protected** ("Please open Telegram"): then record UNVERIFIED (needs an account).
- A protected channel's **discussion group** (`…Group`, linked in its bio) is often NOT protected — scan it.
- TSV columns: date, link, views, PROTECTED, files, own text, reply-to, quoted reply. An upload is often a **reply** to a request whose quoted text holds the designer's store URL — match on all columns, including the store domain; uploads often omit the series name.
- ~45 req/s; 60k ids ≈ 25 min.

## Browser-only sites (`cdp-eval.ts`)
Reddit `.json`, Etsy search, archive.ph, Instagram meta, Cloudflare sites block scripted fetch.
Foreground Edge first, `adb forward`, run, then remove the forward and restore the original app (see file header).
See `sources.md` for per-site endpoints, quirks and what each one can and can't prove.

## Common mistakes
| Mistake | Fix |
|---|---|
| 0 Telegram results reported as "none" | `tg-info` first; preview off/protected = unverified |
| "Never free" from one source | check every official source's archive; name the unarchived window |
| Wayback 402/403 read as paywall | it's the site refusing the crawler |
| API flag `isPaid:false` read as free | check the page's actual download gate (membership plans) |
| Naive max-id search stops at a deleted gap | `tg-max` samples 4096-id windows |
| Lookalike hunting | exact name/size/photo only |
