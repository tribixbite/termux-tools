# Source reference (verified 2026-12)

What each source can show anonymously, how to read it, and what it can't prove.

## Official 3D-model stores
| Source | How | Notes |
|---|---|---|
| Thangs | model page SSR JSON (`"visibility":"paid"`), designer page, `/free-3d-models` tab | `isPaid:false` = not sold singly; membership plans still gate downloads ("Become a member to download"). Wayback captures are often HTTP 402 `Please contact the site owner` = crawler blocked. GCS bucket `production-thangs-public`: images public, listing denied. `api/v4/models/<id>/viewerFile` 404s. |
| prinnit | `api.prinnit.com/designs/<designerId>` (public JSON) | `unlockCost`, `totalUnlocks`, `publishedDate`; `downloadUrl` always empty. Archived in Wayback → history of the price. Images on `images.prinnit.com` (S3, listing denied). |
| Patreon | post pages; Wayback `id_` captures | `current_user_can_view:false` = members only; a tier named "Free" is not a free post. |
| MakerWorld | `__NEXT_DATA__` design fields via browser | Global and China (`makerworld.com.cn`) IDs are unrelated. China search needs ~35 s for Cloudflare; don't map CN ids to global. |
| Printables / Thingiverse / Cults3D / MyMiniFactory / CGTrader / Creality Cloud / nexprint | site search | Most "tagged <series>" uploads are fan add-ons; check uploader. |
| Yeggi / stlfinder / printidex | aggregator search | Mislabel paid as "free"; only link back. Yeggi rate-limits after ~18 queries. |

## Archives
| Source | How | Notes |
|---|---|---|
| Wayback | `leakscan cdx <prefix> [regex]`, `wb-get <ts> <url>` | Pages/API JSON only, never member files. Collapse by urlkey for counts. |
| archive.today | browser only (`cdp-eval`, archive.ph search by URL prefix) | Scripted fetch gets a captcha. |

## Piracy / redistribution
| Source | How | Notes |
|---|---|---|
| Telegram channels | `leakscan tg-info` → `tg-search` (preview on) or `tg-max/tg-date/tg-scan` (preview off) | Protected channels hide captions/files on the web: unverified. Discussion groups often readable. Seen: ForHomeSTL (preview on), STLforest/allstll (protected), STLforestGroup (readable embeds). Uploader tags like `@Print3DWorld` name private source channels. |
| Directory of channels | tgstat (Cloudflare), telemetr.me (`/content/<ch>`: counts + 3 latest posts; post search needs login) | Good for size/subscriber counts only. |
| kemono | `https://kemono.cr/api/v1/patreon/user/<id>/posts?o=N` with header `Accept: text/css` | Coverage window is what matters; report its date range. |
| Reddit | old.reddit `.json` via `cdp-eval` (node is blocked) | r/Piracy threads name current venues. |
| Scribd, GitHub | site search / Firecrawl developer search | Usually description copies, not files. |
| Facebook groups/reels | not readable (Firecrawl unsupported, login wall) | Record as unverified. |

## Marketplaces (photo/name/text copies)
| Source | How | Notes |
|---|---|---|
| Etsy | search + listing JSON-LD via `cdp-eval` | Separate digital-download resale (files) from physical prints (may be licensed: check approved-seller registry). Compare photos side by side; crops/AI upscales of the designer's photo are exact copies. |
| Amazon / Walmart / eBay / Taobao | Firecrawl search + scrape | Name used as brand/variants; Taobao often reuses designer video frames. |

## IP
| Source | How | Notes |
|---|---|---|
| Trademarks | Firecrawl Alexandria `branddb-wipo-int` → `intellectual-property/search_trademarks` | Record serial, filing date, status, classes, and earlier similar marks. |
