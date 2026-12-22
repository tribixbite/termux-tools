# last30days skill — setup, keys & upgrade path (Termux / this device)

Plugin: `last30days@last30days-skill` v3.14.0
Skill dir: `~/.claude/plugins/cache/last30days-skill/last30days/3.14.0/skills/last30days`
Engine: `<skill dir>/scripts/last30days.py` (needs Python 3.12+; box has `python3`=3.13)
Config store: `~/.config/last30days/.env` (append-only; NEVER `>`-overwrite — read then `>>`)
Saved research goes to `LAST30DAYS_MEMORY_DIR` (I use `~/git/research/last30days/`)

## Current state (2026-07-14)

`.env` keys: `XAI_API_KEY`, `SETUP_COMPLETE=true`

doctor tiers:
- **ok / active:** reddit, x (backend=xai), youtube (yt-dlp), hackernews,
  polymarket, github, digg, library
- **off (need a key):** tiktok, instagram, threads, pinterest, linkedin
  (all ScrapeCreators); bluesky; perplexity; jobs; truthsocial; xiaohongshu; web

Note on `web -> off`: doctor reports off because there's no dedicated
Brave/Exa/Serper backend key. General web is still covered two ways — the
engine's keyless floor, and (in Claude Code) my own WebSearch with
`LAST30DAYS_NATIVE_SEARCH=1` plus 2-3 supplements per run. Adding `SERPER_API_KEY`
turns doctor `web` green and matters most for headless/cron runs.

## Working invocation on this box

```bash
SKILL_DIR="$HOME/.claude/plugins/cache/last30days-skill/last30days/3.14.0/skills/last30days"
export LAST30DAYS_PYTHON=python3
export LAST30DAYS_NATIVE_SEARCH=1                 # Claude Code has WebSearch
export LAST30DAYS_MEMORY_DIR="$HOME/git/research/last30days"
python3 "$SKILL_DIR/scripts/last30days.py" "<topic>" --emit=compact \
  --save-dir="$LAST30DAYS_MEMORY_DIR" --save-suffix=v3 \
  --plan "$PLAN_FILE" --x-handle=<h> --subreddits=<a,b> ...
```

---

## Where to put API keys (bluesky / serper / scrapecreators / perplexity)

**Precedence (from `env.py` `load_config`):**
1. process environment (`os.environ`) — **highest**
2. trusted `./.claude/last30days.env` (per-project)
3. `~/.config/last30days/.env` (global) — lowest

So both a shell `export` and the `.env` file work; a process-env value wins on
conflict.

**Recommendation: keep every key in `~/.config/last30days/.env`.** The engine
loads that file explicitly on every run regardless of which shell launched it —
it's the guaranteed path and the skill's own store (the xAI key already lives
there). Format, one per line:

```
XAI_API_KEY=xai-...
BSKY_HANDLE=you.bsky.social
BSKY_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx
SERPER_API_KEY=...
SCRAPECREATORS_API_KEY=...
PERPLEXITY_API_KEY=...
INCLUDE_SOURCES=tiktok,instagram,youtube_comments,tiktok_comments,instagram_comments,bluesky
SETUP_COMPLETE=true
```

**Can they go in `~/.bashrc` instead?** Yes for your own interactive runs —
`export KEY=val` in bashrc takes precedence (rule 1). Two caveats:
- Claude Code's Bash tool runs non-interactive subshells that may not source
  `~/.bashrc`, so a key that's *only* in bashrc might be invisible to a run I
  drive. `.env` has no such ambiguity.
- bashrc is more likely to be synced/backed-up/committed than `~/.config`. Keep
  secrets out of anything that reaches git. Don't split keys across both files —
  pick `.env` as the single source of truth to avoid drift.

After adding keys, turn the paid sources on with `INCLUDE_SOURCES=...` (see
above) and verify with:
`python3 "$SKILL_DIR/scripts/last30days.py" doctor`

## What `setup --github` actually does

It runs the **ScrapeCreators GitHub device-auth flow** (not a general setup):
submits a device code, copies the code to your clipboard, opens a browser to
github.com's device page, then polls until you authorize — on success it fetches
and writes `SCRAPECREATORS_API_KEY` into `~/.config/last30days/.env`
automatically. `--github-start` + `--github-poll` are the two halves; `--github`
chains them.

**On this headless Termux box you don't want it.** The clipboard-copy and
browser-open steps assume a desktop; there's no desktop browser here. Since
you're pasting keys by hand anyway, just add `SCRAPECREATORS_API_KEY=...` to
`.env` directly — same result, no flow. (Also: if your GitHub is already linked
to a ScrapeCreators account, the flow returns "Authorized but failed to fetch
API key" and you'd copy the key from scrapecreators.com regardless.)

---

## Go CLIs: digg / arxiv / techmeme — FIXED (were blocked)

**Status: built and installed** to `~/.local/bin/{digg-pp-cli,arxiv-pp-cli,techmeme-pp-cli}`.
Digg now shows `ok` in doctor.

**The blocker:** auto-setup runs `bunx @mvanhorn/printing-press-library install
<name> --cli-only`, which `go install`s modules whose `go.mod` declares
`go 1.26.5`. Termux's pacman only has **Go 1.26.3**, and Google publishes **no
android/arm64 Go toolchain** to auto-download, so `go` aborts with
`download go1.26.5 for android/arm64: toolchain not available`. (`npx` also fails
here with rc=127 `printing-press-library: not found` — use `bunx`.)

**The fix (reproducible):** `scripts/build-printing-press-clis.sh` clones the
monorepo, lowers each `go 1.26.5` directive to `1.26.3` (none of these CLIs use
1.26.5-only features — verified: all three compile and run), pins
`GOTOOLCHAIN=local` so `go` never tries to fetch a toolchain, and builds native
android/arm64 binaries. Pure-Go deps (modernc sqlite, quic-go), so no CGO/NDK.

```bash
bash scripts/build-printing-press-clis.sh            # all three
bash scripts/build-printing-press-clis.sh digg       # just one
```

Re-run after Termux ships Go >= 1.26.5 (then the sed patch becomes a no-op), or
to refresh the CLIs. This down-patch is the general recipe for ANY Go tool that
fails on Termux solely because of a `go >=` directive newer than the packaged
toolchain — distinct from the faccessat2/SIGSYS class in `~/.claude/CLAUDE.md`
(that's a runtime seccomp issue fixed with `proot -0`; this is a build-time
version gate).

---

## Upgrade paths still open

1. **ScrapeCreators key** — biggest unlock: TikTok + Instagram (+ Threads,
   Pinterest) posts AND top comments, YouTube/TikTok/IG comment mining, and a
   Reddit rate-limit backup. 10k free calls. Add `SCRAPECREATORS_API_KEY` +
   `INCLUDE_SOURCES=tiktok,instagram,...`.
2. **Serper** (`SERPER_API_KEY`) — makes doctor `web` green; best for cron.
3. **Bluesky** (`BSKY_HANDLE` + `BSKY_APP_PASSWORD`) — free extra social lane;
   add `bluesky` to `INCLUDE_SOURCES`.
4. **Perplexity** (`PERPLEXITY_API_KEY`) — grounded synthesis; per-run
   `--search perplexity` or `INCLUDE_SOURCES=perplexity`.
5. **Local notes** — `--corpus <dir>` folds your own files in, offline.

---

## Why the ThinkNode M3 was missed, and how to not miss the next one

The Elecrow **ThinkNode M3** (nRF52840 + LR1110, GNSS, 770mAh magnetic charge,
IP66, temp/humidity/accelerometer, ~$39.90, early 2026) is a textbook slim card
tracker — as on-topic as the WisMesh Tag — yet neither the first WebSearch pass
nor the last30days run surfaced it. Root causes:

- **Seed bias in pre-research.** My WebSearches were seeded with devices I
  already knew (T1000-E, Heltec T1, WisMesh, T-Echo, Wio). I never ran a
  vendor-enumeration sweep ("all card-sized Meshtastic trackers 2026",
  "Elecrow ThinkNode lineup"), so a newer/less-covered SKU fell through. It only
  appeared as a side effect of chasing the ThinkNode **M9** firmware PR.
- **Query plan named products, not the category.** The last30days plan listed
  specific model names; it never told the engine to look for "Elecrow / ThinkNode".
  Reddit/X matching keys off those strings, so M3 threads (fewer to begin with)
  scored low or were filtered by the relevance floor.
- **Shallow Reddit depth.** Default depth pulled ~17 Reddit items. M3 chatter is
  thin this window; `--deep` (50-70 Reddit) plus more subreddits would raise the
  odds of catching a low-volume device.
- **No category-peer expansion for Meshtastic hardware.** The skill's
  Step 0.55 category table (Section 2a) has no "meshtastic/LoRa hardware" entry,
  so it never auto-adds vendor/hobby subs.

**Changes to make (for how I run this, and worth upstreaming):**
1. **Enumerate before researching.** For any "devices like X" question, first run
   a vendor sweep (Seeed, RAK, Heltec, LilyGO, Elecrow, Waveshare, B&Q/muzi
   resellers) and a "complete list / roundup 2026" query, THEN research the union
   — don't seed only from memory.
2. **Name vendors + product families in the query plan**, not just model names:
   add subqueries for "Elecrow ThinkNode", "Seeed SenseCAP/Wio", "RAK WisMesh",
   "LilyGO T-Echo/T-Deck".
3. **Use `--deep` for niche-hardware topics** so low-volume devices clear the
   relevance floor.
4. **Widen subreddits:** r/meshtastic (dedicated) + r/MeshCore, r/LoRa,
   r/amateurradio, r/AR15 (tacticalgear crossover), r/foldingphone — and add a
   "meshtastic hardware" category-peer group to Step 0.55.
5. **Add a completeness check:** after synthesis, ask "which vendors in this
   category did NOT appear?" and do one more targeted pass. M3 would have been
   caught by "did Elecrow ship anything card-sized?"

These are captured here so a future run (or a maintainer patching the skill's
Step 0.55 category table) can apply them.

---

## Reddit lane status (2026-12-17)

No `SCRAPECREATORS_API_KEY`, so Reddit runs only on the keyless pipeline
(`reddit_keyless.py`): `search.rss` discovery → shreddit listing/comment
partials → arctic-shift score backfill. The July meshtastic run got 17 threads
this way. On 2026-12-17 it returned **0 threads**. `search.rss` answered
429/404, the shreddit `/svc` comment endpoint answered 403, and `search.json`
answered 403. That happened even with the skill's own browser User-Agent.
- `reddit_rss.py` hardcodes `t=month` in every feed URL, so `--days 365` does
  **not** widen Reddit discovery. Evergreen product-review questions get nothing
  from this lane even when it isn't throttled.
- Keyless fallback that still answered: `https://api.pullpush.io/reddit/search/{comment,submission}/?q=...`
  (archive, all-time, 200 OK). arctic-shift `/api/comments/search` returned "Timeout. Maybe slow down".
- The fix the skill itself suggests is a ScrapeCreators key, which also covers
  comment search, an all-time `timeframe` and Reddit rate-limit backup.

---

## Reddit-capable API keys (set up 2026-12-17)

All keys live in `~/.config/api-keys.env` (0600, `set -a; . ~/.config/api-keys.env; set +a`).
Email/password logins (only where Google sign-in wasn't offered) are in `~/.config/service-logins.env`.
`SCRAPECREATORS_API_KEY`, `SERPER_API_KEY` and `EXA_API_KEY` are also in `~/.config/last30days/.env`.
With those keys the last30days Reddit lane runs on ScrapeCreators (4 threads with comments, vs 0 keyless), and
`native_web_backend` became `exa`.

| Service | Env var | Free allowance | Reddit test (2026-12-17) |
|---|---|---|---|
| ScrapeCreators | SCRAPECREATORS_API_KEY | 100 credits, one-time | `/v1/reddit/search` OK |
| Social Fetch | SOCIALFETCH_API_KEY | 100 credits | `/v1/reddit/search` OK. Same results as ScrapeCreators |
| EnsembleData | ENSEMBLEDATA_TOKEN | 50 units/day, 7-day trial | `/apis/reddit/keyword/search` OK (`cursor=` param required). Same results again |
| Redditapis | REDDITAPIS_KEY | $0.50 | `/api/reddit/search/comments?q=` OK (returns parent post + comment author, not comment body) |
| Xpoz | XPOZ_API_KEY | 500 credits | `/api/data/reddit/posts/live` OK |
| Apify | APIFY_API_TOKEN (expires 2027-03-19) | $5/month | `trudax~reddit-scraper-lite` OK, posts + comments |
| Bright Data | BRIGHTDATA_API_KEY | 5,000 credits | REST datasets API: "Customer is not active". MCP `https://mcp.brightdata.com/mcp?token=` works (search_engine, web_fetch) |
| ScraperAPI | SCRAPERAPI_KEY | 1,000/month | www.reddit.com thread HTML OK; old.reddit = block page; `.json` = 500 |
| Scrapfly | SCRAPFLY_API_KEY | 1,000 credits | `asp=true` thread HTML OK, 1 credit |
| Serper | SERPER_API_KEY | ~1,780 balance | Google search finds Reddit threads, but (2026-12-22) ~7 of 10 links come back as `google.com/goto?url=<token>`; a manual fetch only sometimes 302s to the real URL (fresh ones return a JS page), so `reddit.ts google` now tries SerpApi first |
| Tavily | TAVILY_API_KEY (new key "last30days") | 1,000/month | Works, but `include_domains:[reddit.com]` returns 0 (Reddit not indexed) |
| Exa | EXA_API_KEY | — | Works, but `includeDomains:[reddit.com]` returns 0 |
| SerpApi | SERPAPI_API_KEY | 250/month | Google `site:reddit.com` OK (phone-verified 2026-12-17) |
| Pullpush | none | free | Works but slow/flaky (10 s, sometimes times out) |
| AnyAPI (added 2026-12-18) | ANYAPI_API_KEY | ~$0.10 wallet, no card | `POST /v1/run/reddit.search` $0.00035, `reddit.search_comments` $0.0028, `reddit.post_comments` $0.0005/page (flat, `parentId`; `pages` ≤10 paged server-side). Balance: `GET /v1/balance` |
| Scavio (added 2026-12-18) | SCAVIO_API_KEY | 50 one-time credits, no card | `POST /api/v1/reddit/search` and `/search/comments` OK, 1 credit each; post search takes only `query`. Usage: `GET /api/v1/usage` |

Gotchas found while setting these up:
- The phone's private DNS (AdGuard) blocks brightdata.com. Signup needed `private_dns_mode` switched
  to opportunistic temporarily (restored after).
- cfc-bridge clicks don't trigger Google OAuth buttons. Use an adb `input tap` with Edge in the
  foreground. To read a "shown once" key: override `navigator.clipboard.writeText` in the page,
  then click the site's Copy button.

Official Reddit Data API (checked 2026-12-18 against Reddit's Data API Wiki, Responsible Builder Policy and
/dev/api, fetched via ScraperAPI): OAuth is mandatory and unauthenticated traffic "will be blocked"; new clients need
explicit approval (form, no self-serve app creation), so a keyless or self-registered call can't be fixed. Free
tier, if approved: 100 QPM per client id (`X-Ratelimit-*` headers). `/search` `type` is only `sr,link,user` (no
comment search). Big threads page via `/comments/{article}?limit=&depth=` plus `/api/morechildren`
(`link_id`, `children` ≤100 ids, one request at a time).

Thread completeness on a 73-comment thread (2026-12-18): redditapis `/comments/expanded` 72 (reports
`expansion.complete`), AnyAPI 47 with 5 pages, ScrapeCreators 46 with 3 cursor pages (nested `replies.more`
not followed), Social Fetch 45 with 2 pages. ScrapeCreators `post/comments` with `trim=true` returned an empty
post for this thread, so the CLI no longer sends `trim`.

Candidates checked but not set up (2026-12-18): fetcher.sh ($0.002/call, crypto-only top-up), StableSocial
(x402 wallet; resells Data365/ScrapeCreators), reddapi.dev (3 calls/week free, semantic index, no threads),
SocialKit (no Reddit search or comments), BrowserAct (browser-template workflows), Fiber AI (card required,
no Reddit endpoints in its API docs).

Reusable CLI over all of these: `~/.claude/skills/reddit-research/reddit.ts` (search / google / thread / credits with provider fallback). `~/.secrets` now sources `~/.config/api-keys.env`.
