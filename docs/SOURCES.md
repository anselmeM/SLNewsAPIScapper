# News and video sources

`src/config/sources.ts` (news RSS), `src/config/video-sources.ts` (YouTube
channels) and `src/config/sitemap-sources.ts` (numbered WordPress sitemaps)
are the single source of truth for ingestion. `src/config/taxonomy.ts` maps
publisher tags to canonical topics.

## Check the live contract

```bash
npm run sources:check            # human-readable report; exits 1 on any failure
npm run sources:check -- --json  # machine-readable JSON
npm run sources:check -- --no-sample  # skip the per-news-source article selector check
```

For every configured source the checker reports HTTP status, item count, latest
published timestamp, and — for news feeds — whether the configured content
selector still matches paragraphs on the newest article. A weekly GitHub
Actions workflow (`.github/workflows/sources-check.yml`, Mondays 06:00 UTC)
runs the same command and fails on regressions.

## Current configured sources

News feeds (9): The Sierra Leone Telegraph, Politico SL, Concord Times,
Sierraloaded, The Calabash, AYV News, Cocorioko, Football Sierra Leone (sports,
added 2026-12-21), and MoPED (Ministry of Planning and Economic Development,
official government source, added 2026-12-21).
Video channels (8): AYV Media Empire, AYV News, SLBC News, Sierraloaded TV,
WI YONE BLOG MEDIA SL, Wi Yard, Komon-Tok, Vickie Remoe.
Sitemaps (1): The Sierra Leone Telegraph numbered post sitemap.

The 2026-12-21 live `npm run sources:check` passed all configured feeds,
channels and the sitemap. Selector updates from that check:
Politico SL (encoded relative feed links + `.entry-content p`), Concord Times
(`.td-post-content p`), The Calabash (Elementor/Newspaper `.tdb-block-inner > div`
paragraphs). Politico SL's newest feed item is dated June 2026, so its feed is
reachable but stale — watch it before relying on it for fresh coverage.

**Considered, not configured:** `statehouse.gov.sl/feed` is active (official
Office of the President releases) but article bodies are embedded PDFs with no
HTML paragraphs; `moe.gov.sl/feed` (Ministry of Energy) likewise has no body
paragraphs in the article HTML. Add them only after PDF/attachment extraction
exists. Awoko (`https://awokonewspapersl.com/feed`) stays deliberately absent:
it answers a Cloudflare challenge (HTTP 403) to server-side clients. Only add
it back if there is an official feed/partner endpoint or permission — do not
add Cloudflare-bypass code.

## Adding a source

1. Find the canonical RSS/Atom feed (or official partner endpoint). Confirm it
   parses and returns recent items with links and publication dates.
2. Check the article page markup and choose a stable `contentSelector` for body
   paragraphs (h2/h3 headings are included where appropriate). Extraction now
   falls back to JSON-LD and readability-style paragraphs, but the selector
   check should still pass.
3. Add the entry to the relevant config file. Keep the `name` stable — it is
   stored on existing rows as `Article.source` / `Video.channelTitle`-adjacent
   metadata and used by API `source`/`channel` filters.
4. Add/adjust tests in `src/__tests__/config.test.ts` or
   `src/__tests__/video-sources.test.ts` and run `npm run sources:check`
   against the live source to confirm the selector.
5. Include the verification date and reason (`note`) in the config comment so
   dormant sources can be pruned later.
