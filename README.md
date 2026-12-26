# Sierra Leone News API Scraper

Aggregates articles from Sierra Leone outlets — **The Sierra Leone Telegraph**, **Politico SL**, **Concord Times**, **Sierraloaded**, **The Calabash**, **AYV News**, **Cocorioko**, **Football Sierra Leone** and **MoPED** — via RSS feeds and sitemaps, ingests news videos from broadcaster channels, stores everything in PostgreSQL, and serves it through a REST API.

Two API surfaces are exposed:

- **`/v1/*` — the sellable product contract.** Versioned, paginated metadata + summary + preview image URL (`{ data, meta }` envelope). Full article text is **never** returned; customers get the headline, summary, source, category, link, preview `image_url`, and published date. Anonymous app readers use the public read-only aliases `/v1/public/news` and `/v1/public/videos` (same metadata-only payloads, still under the global rate limiter).
- **`/api/*` — the internal surface.** The legacy routes remain available for the Salone Daily app (customer #1) and internal tooling. `/api/news` returns the full article rows, including `paragraphs`; `/api/news/:id` serves a single story. The app prefers `/v1/news` for feed previews and falls back to `/api/news` only when an older deployment answers that route with `404`; single-story fetches still use `/api/news/:id`. Never expose `/api/*` to paying customers.

## Stack

- **Neon** — Serverless PostgreSQL
- **Render** — Hosting (web service + cron)
- **Prisma 7** — ORM + migrations
- **Express 5** — REST API
- **Cheerio + rss-parser** — Content scraping
- **TypeScript 7 + tsx** — Build and local execution

## Requirements

- Node.js **>= 22.12** (`package.json` `engines`; `.nvmrc` pins Node 22)
- A PostgreSQL database (Neon or local)

## Quick start

```bash
cp .env.example .env     # fill DATABASE_URL + API_KEY; set NODE_ENV=development locally
npm install              # runs prisma generate + installs Husky hooks
npm run db:migrate:deploy  # apply the committed Prisma migration
npm run dev              # API only (tsx watch, no scraping)
```

The API listens on `PORT` (default `3000`). For a throwaway local database you can use `npm run db:push` instead of `db:migrate:deploy`; production always uses migrations.

## API

Except for the public read-only feeds (`/v1/public/news`, `/v1/public/videos`), every `/api/*` and `/v1/*` data route requires an API credential in the `Authorization` header:

```http
Authorization: Bearer <API_KEY | Better Auth session JWT | slk_... customer key>
```

Credentials carry scopes: **`v1:read`** for the authenticated sellable `/v1/*` routes and **`internal:read`** for the legacy full-text `/api/*` routes. A missing or invalid credential gets `401`; a valid credential that lacks the scope for the route gets `403`. If neither `API_KEY` nor `BETTER_AUTH_URL` is configured, data routes return `500` (fail closed). See [API keys and scopes](#api-keys-and-scopes).

| Method | Endpoint             | Auth                     | Description                                                                                                                             |
| ------ | -------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/`                  | Public                   | Service metadata and endpoint list                                                                                                      |
| GET    | `/api/news`          | Bearer · `internal:read` | **Internal** full-text articles (legacy page/limit pagination; `source`, `q`, `topic`)                                                  |
| GET    | `/api/news/:id`      | Bearer · `internal:read` | **Internal** full article row by ID, including `paragraphs`                                                                             |
| GET    | `/api/videos`        | Bearer · `internal:read` | **Internal** videos (legacy page/limit pagination; `channel`, `category`, `q`, `topic`)                                                 |
| GET    | `/api/videos/:id`    | Bearer · `internal:read` | Video by numeric ID or YouTube video ID                                                                                                 |
| POST   | `/api/videos/sync`   | Bearer · `internal:read` | Trigger a synchronous video feed ingestion (`409` if already running, `429` during cooldown)                                            |
| GET    | `/api/stats`         | Bearer · `internal:read` | Aggregate counts, runtime metrics, freshness, data-quality counters and last ingestion run summary                                      |
| GET    | `/api/stats/sources` | Bearer · `internal:read` | Persisted per-source ingestion health and backoff state (news feeds and video channels)                                                 |
| GET    | `/api/health`        | Public                   | **Liveness** — 200 while the process is alive; never queries the database                                                               |
| GET    | `/api/ready`         | Public                   | **Readiness** — cached database probe; 503 when the database is unreachable                                                             |
| GET    | `/v1/news`           | Bearer · `v1:read`       | **Sellable** paginated article metadata + summary + preview `image_url` (`page`/`cursor`, `page_size`, `source`, `category`, `topic`, `from`, `to`, `q`) |
| GET    | `/v1/videos`         | Bearer · `v1:read`       | **Sellable** paginated video metadata + playback URLs (`page`/`cursor`, `page_size`, `channel`, `category`, `topic`, `from`, `to`, `q`) |
| GET    | `/v1/stats`          | Bearer · `v1:read`       | Sanitized public metrics: content totals, latest timestamps and freshness                                                               |
| GET    | `/v1/public/news`    | Public                   | Public read-only article metadata + summary + preview `image_url` (same `{ data, meta }` contract as `/v1/news`; rate limiter applies) |
| GET    | `/v1/public/videos`  | Public                   | Public read-only video metadata + playback URLs (same contract as `/v1/videos`; rate limiter applies)                                   |
| GET    | `/docs`              | Public                   | Swagger UI (public; own `DOCS_RATE_LIMIT_MAX` limiter)                                                                                  |
| GET    | `/v1/docs`           | Public                   | Swagger UI, versioned alias (same docs limiter)                                                                                         |

Public routes (`/`, `/docs`, `/v1/docs`, `/api/health`, `/api/ready`, `/v1/public/news`, `/v1/public/videos`) need no credentials. The public feeds are summary-only (plus preview image URL) aliases of the `/v1` feeds and stay under the global rate limiter. Both probes (`/api/health`, `/api/ready`) are exempt from the rate limiter; the docs UI has its own limiter (see [Rate limiting](#rate-limiting)).

### API keys and scopes

Two scopes gate the two API surfaces:

| Scope           | Grants                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v1:read`       | All sellable routes: `/v1/news`, `/v1/videos`, `/v1/stats` (sanitized public projection)                                                                                                 |
| `internal:read` | The legacy full-text surface used by the Salone Daily app: `/api/news`, `/api/videos`, `POST /api/videos/sync`, `/api/stats`, `/api/stats/sources`, `POST /api/stats/image-backfill/ack` |

Three kinds of credential are accepted:

- **Static `API_KEY`** — `Authorization: Bearer <API_KEY>`. Gets `STATIC_KEY_SCOPES` (default `internal:read,v1:read`, preserving the pre-scopes behaviour).
- **Better Auth session JWT** — when `BETTER_AUTH_URL` is set, or by default in production against the current public web origin (`https://sl-news.vercel.app`). Better Auth signs short-lived JWTs; the server fetches JWKS from `${BETTER_AUTH_URL}/api/auth/jwks` (override with `BETTER_AUTH_JWKS_URL`) and verifies issuer/audience/base URL plus signature/expiry. Gets `BETTER_AUTH_SCOPES` (default `internal:read,v1:read`). Set `BETTER_AUTH_URL` explicitly when the custom domain goes live.
- **Customer API keys** — DB-backed per-customer credentials with a `slk_` prefix. They get exactly the scopes stored on their row; the prefix routes verification to the database, so only these tokens cause a DB lookup.

In production, narrow the legacy credentials instead of leaving blanket access: e.g. a static key limited to the app's internal path and customers limited to `v1:read`:

```bash
STATIC_KEY_SCOPES=internal:read   # keep internal scope for single-story fetches and legacy fallback
BETTER_AUTH_SCOPES=v1:read        # signed-in customers can only read the sellable surface
```

Unknown scope names in `STATIC_KEY_SCOPES`/`BETTER_AUTH_SCOPES` are ineffective (they never match a route's required scope).

**Customer key administration** (needs `DATABASE_URL`; run locally or as a one-off Render job/shell):

```bash
# Create: prints the raw slk_... key exactly once — only its SHA-256 hash is stored
npm run keys:create -- --name "Acme News" --scopes v1:read
npm run keys:create -- --name "Acme News" --scopes v1:read --expires-at 2027-01-01T00:00:00Z

# List: id, name, scopes, active, createdAt, lastUsedAt, expiresAt, today's requests
npm run keys:list

# Revoke (sets active=false; the row and its usage history remain)
npm run keys:revoke -- --id 3
```

**Responses:** `401` for a missing/unknown/revoked/expired credential, `403` for a valid credential without the route's scope (the body includes `required_scope`), and `503` if the database is unavailable while verifying a customer key (so an outage is never mistaken for a revoked key).

**Verification cache:** successful verifications are cached for `API_KEY_CACHE_TTL_MS` (default 30 s) per instance and unknown keys are negatively cached for 5 s. Revocation and scope changes therefore take effect within that window (restart the API to apply immediately). Bad tokens without the `slk_` prefix never touch the database.

**Usage metering:** each successful customer-key verification records a per-key, per-UTC-day request count (`ApiKeyUsage`) and throttles `lastUsedAt` to at most once a minute. Writes are fire-and-forget/advisory — they never block or fail authentication — and `npm run keys:list` shows today's count. There is no billing/quota integration yet; quotas are currently only the existing per-credential rate limit. Raw keys and bearer tokens are never logged; only the key id and its scopes are.

### Health and readiness

- **`GET /api/health` — liveness.** Answers "is the process up?" with `200` and `{ status: 'ok', service: 'sl-news-api', uptime_seconds, timestamp }`. It never queries the database, sends `Cache-Control: no-store`, and is exempt from the rate limiter, so a database outage cannot make the platform restart an otherwise healthy process. Render's `healthCheckPath` stays `/api/health`.
- **`GET /api/ready` — readiness.** Answers "can this instance serve traffic?" by checking the database through a probe cached for 5 seconds: `200 { status: 'ready', database: 'connected', timestamp }` or `503 { status: 'degraded', database: 'disconnected', timestamp }`. Also `Cache-Control: no-store` and limiter-exempt. **Monitoring and alerting should poll `/api/ready`**, not `/api/health`.

### Request IDs

Every response carries an `X-Request-Id` header. A syntactically valid inbound id (`[A-Za-z0-9._-]{8,128}`) is echoed so traces propagate across services; anything else is replaced with a generated UUID (which also prevents log/trace injection). The id is carried in the pino access logs and included as `request_id` in 404/4xx/5xx JSON error bodies — quote it when reporting a request. It is not in the CORS exposed-header list, so cross-origin browser JavaScript cannot read it (server-to-server and same-origin clients can).

### Monitoring and alerting

External observability platforms (Sentry/OTel/Prometheus) are not wired up; the scrape worker can POST failed, deadline-truncated or all-video-channels-failed runs to an optional `ALERT_WEBHOOK_URL` (Slack- or Discord-compatible JSON), or hook the built-in signals into Render notifications or your own tooling:

- Poll `/api/ready` and page on `503` (database unreachable).
- Poll `/api/stats` (bearer key required) and alert on `freshness.articles.stale` / `freshness.videos.stale`. `freshness.*.lag_seconds` is the current ingestion delay; a feed with no ingested data reports `lag_seconds: null` and `stale: true` (no data is not healthy). The threshold is `FRESHNESS_MAX_AGE_MS` (default 2 hours).
- Use `X-Request-Id` to correlate a support report with the matching access-log line or 5xx error.
- Track the data-quality counters on `/api/stats`: `articles.missing_date`, `articles.empty_content` and `videos.missing_date`. Rising `empty_content`/`missing_date` means extraction or repair is falling behind.
- `/api/stats` `runtime` (`uptime_seconds`, `process_started_at`, `memory_rss_mb`, `node_version`, `requests_total`, `requests_by_status`) describes the current process only: the counters are in-memory and reset on every deploy/restart, so treat them as process-local signals rather than durable metrics.
- `/api/stats` `ingestion` holds the last persisted ingestion run (`status`: `ok`/`partial`/`failed`, duration, `deadline_reached`, and per-phase counts for feeds, content repairs, image backfill, sitemap and videos). A run with no successful configured news feed or video channel exits `npm run scrape` with code `1`; partial failures and deadline truncation exit `0` but stay visible in `ingestion`.
- `/api/stats/sources` returns the worker-persisted per-source health and backoff snapshot (`kind: 'news' | 'video'` keeps feeds and channels with the same name apart). Persisting it in `runtime_state` is what makes backoff survive the hourly worker's fresh process and lets the web service serve the same view.
- The scrape worker takes a Postgres-backed lease (`runtime_state` key `ingestion_lease`) for the deadline window plus 10 minutes before doing any work. An overlapping cron or manual `npm run scrape` returns status `skipped` without touching data or overwriting `ingestion_last_run`; a crashed run's lease expires so a later tick can proceed, and a release only deletes a lease still owned by that run.

### Pagination

`/v1/news` and `/v1/videos` (and their public read-only aliases `/v1/public/news` and `/v1/public/videos`) support two mutually exclusive pagination modes:

- **Page-based (default).** `?page=2&page_size=50`. `meta` contains `page`, `page_size`, an exact `total`, `has_more`, and a `next_cursor` (a keyset position for the last row when `has_more` is true, otherwise `null`).
- **Cursor-based (keyset).** `?page_size=50&cursor=<opaque>`. Passing `page` and `cursor` together returns `400`. Cursor mode skips the `COUNT(*)`: `meta.page` and `meta.total` are `null`, `meta.page_size` is echoed, `meta.has_more` reports whether more rows exist, and `meta.next_cursor` is the cursor for the next page (`null` on the last page).

A client can start with page mode and switch to cursor mode by passing the `next_cursor` from a page-mode response, or start directly with a cursor obtained from a previous cursor-mode response.

Cursors are opaque (a base64url-encoded keyset position) — do not parse, construct, or reuse one across different filters; pass back exactly what `meta.next_cursor` returned.

```bash
GET /v1/news?page_size=50&cursor=<opaque>   # pass meta.next_cursor from a page-mode or cursor-mode response
```

The legacy `/api/news` and `/api/videos` routes stay page-based for the Salone Daily app's legacy fallback/single-story paths: `limit` above 100 is still clamped silently as before, but `page` is capped at 10,000 and absurd/deep offsets now return `400` instead of a Prisma overflow `500`.

### Date filters

`from` / `to` accept ISO dates or date-times on the list routes. Validation is strict:

- impossible calendar dates such as `2026-02-30`, `2026-13-01` or `2026-00-10` return `400` instead of being silently rolled over by `Date`;
- a date-only `to` (e.g. `to=2026-08-07`) means "end of that UTC day" (23:59:59.999) and that adjustment happens **before** the `from > to` check, so a same-day window like `from=2026-08-07T12:00:00Z&to=2026-08-07` is valid;
- `from` later than `to` returns `400`.

### Video sync trigger

`POST /api/videos/sync` runs a full video ingestion synchronously (the hourly cron is the normal path). Overlap is guarded:

- a second request while a sync is in flight returns `409 { "error": "Video sync already in progress" }`;
- after a run finishes, a `VIDEO_SYNC_COOLDOWN_MS` cooldown (default 30 s; `0` disables it) applies, returning `429 { "error": "Video sync is cooling down", "retry_after_seconds": n }` with a matching `Retry-After` header;
- the guard is in-process state, so keep the API to a single instance (as the blueprint does).

### Rate limiting

- **100 requests / 15 minutes** per caller by default.
- Keyed by the **client IP** (IPv6 normalised to the `/64` subnet). The limiter runs before authentication and ignores `Authorization`, so invented bearer values cannot mint fresh budgets; per-credential quotas are not applied.
- Configurable with `RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW_MS`.
- `TRUST_PROXY_HOPS` (default `1`) tells Express how many reverse-proxy hops to trust for `X-Forwarded-For`; Render terminates TLS in front of the app, so `1` is correct there.
- Exceeding the limit returns `429` with `Retry-After` and `RateLimit-*` headers.
- The docs UI is throttled separately: `/docs` and `/v1/docs` use their own limiter (`DOCS_RATE_LIMIT_MAX`, default **300 per window**) and are skipped by the API limiter, so loading Swagger never consumes a caller's API budget. `DOCS_RATE_LIMIT_MAX=0` is treated as invalid and falls back to the default; the window is shared via `RATE_LIMIT_WINDOW_MS`.
- The limiter's store is in-memory: run a **single instance** (as the blueprint does); with multiple instances each gets its own budget.

### Caching and CORS

Data responses (authenticated routes and the public read-only feeds) use `Cache-Control: private` so intermediary caches cannot serve one caller's data to another. CORS exposes `X-Total-Count` plus the `RateLimit-*` and `Retry-After` headers so browser clients can read pagination and throttle state.

### Search indexes

Keyword search (`q`) is still a case-insensitive `ILIKE '%term%'` over title/description (and channel for videos). The `prisma/migrations/20261021000000_search_indexes` migration adds the indexes that keep those scans cheap as the archive grows:

- `pg_trgm` GIN trigram indexes on `Article.title`/`description` and `Video.title`/`description`/`channelTitle` — most effective for search terms of **3+ characters** (shorter terms are below trigram granularity).
- GIN indexes on the `category` arrays for `hasSome` category filters.
- Composite `(source, pubDate)` and `(pubDate, id)` indexes, plus `(channelTitle, publishedAt)` and `(publishedAt, id)` for videos, to support filtered feeds and the keyset cursor order.

The migration runs as part of the normal deploy (`prisma migrate deploy`), needs the migration role to be able to `CREATE EXTENSION pg_trgm` (Neon and Render PostgreSQL support it), and builds indexes **non-concurrently**, which takes a brief write lock — run it in a quiet window on a large existing table. Existing databases still need the one-time `npm run db:baseline` before the first `db:migrate:deploy` (see [Deploy to Render](#deploy-to-render)).

## Ingestion pipeline

`npm run scrape` (used by the hourly Render cron) and `npm run dev:all` (ingest, then serve) run one ingestion cycle: YouTube channel feeds (first, so archive work can never starve video sync) → RSS/Atom article feeds → missing-content repairs → image backfill → Telegraph sitemap backfill.

- **Shared HTTP retry path.** Feeds, article pages, sitemap pages, and YouTube feeds all go through the same client (`fetchWithRetry`, with feeds parsed from the fetched body via `rss-parser`'s `parseString` — 15 s feed timeout). Transient network errors, `5xx`, and `429` are retried up to 3 attempts with exponential backoff (1 s, 2 s, 4 s, capped at 30 s) plus bounded jitter. `429`/`503` honour `Retry-After` (delta-seconds or HTTP-date, capped at 30 s); other `4xx` are not retried (a `404` on a numbered sitemap page means "end of sitemap"). Each request can also carry an absolute deadline so retries never extend a run past its budget.
- **Conditional GET and persisted sitemap state.** Feed and sitemap HTTP validators (`ETag`/`Last-Modified`) are stored in `runtime_state` (`ingestion_cache`); `304 Not Modified` skips feed parsing, and sitemap walks converge on two known pages or an unchanged `lastmod` high-water mark. A persisted archive cursor resumes older sitemap pages (up to 3 per run) instead of restarting from page 1.
- **Extraction fallback.** Configured content selectors are tried first; when a publisher changes markup or renders bodies client-side, ingestion falls back to JSON-LD `articleBody`, then a readability-style paragraph sweep with navigation/share/footer chrome stripped. Page `og:description`/meta descriptions fill in missing summaries; nothing is fabricated from short paragraphs.
- **Per-host pacing and bounded concurrency.** `SCRAPER_REQUEST_DELAY_MS` (default 1000 ms) spaces request starts to the same host inside the retry client; `SCRAPER_CONCURRENCY` (default 2) bounds concurrent article-page processing within a feed and concurrent video channels. Live dedupe ordering across feeds stays sequential (first publisher wins).
- **Graceful run deadline.** `INGESTION_DEADLINE_MS` (default 45 minutes) is a wall-clock budget for the whole cycle. Once it is reached, no new article source, sitemap page/item, or video channel is started; in-flight work is allowed to finish and the run exits cleanly. Pending work resumes on the next hourly run — it is a graceful stop, not a hard cancellation.
- **Batched dedupe.** Each feed does one `article.findMany` link lookup and each video channel one `video.findMany` videoId lookup, instead of one query per item; the sitemap walk keeps one in-memory set of known links.
- **One page fetch per new article.** Paragraphs and `og:image` are extracted from the same article-page request; an image already present in the feed HTML is preferred and skips the page fetch entirely. Existing articles only get the cheap inline metadata backfill plus brief recent-story refreshes (image page fetches remain capped at 10 per run within 60 s); when feed and meta summaries are absent, a deterministic first-sentence/word-boundary summary of extracted paragraphs (max 300 chars) is stored.
- **Video refresh and persisted subject tags.** Each channel's latest Atom entries refresh changed title, description, thumbnail, channel, category, `topics`, `teams` and `isShort` flags without touching the original publication date; new videos are created with `topics`/`teams`/`isShort`. Subject tags (`teams`: follow ids such as `team:leone-stars`, `league:afcon`) are stored on articles and videos at ingest, and `/v1/news`, `/v1/videos` and legacy `/api/news` prefer the persisted tags with a derivation fallback for rows awaiting backfill.
- **Sitemap convergence.** The walk keeps its 20-page and 50-ingest-per-run caps and now stops after 2 consecutive fully-known pages. `404`/`410` is treated as the normal end of the sitemap; any other failure logs an error and stops the walk (it no longer pretends the sitemap ended).
- **User agent.** Defaults to the existing browser-like Chrome UA; set `SCRAPER_USER_AGENT` to a descriptive bot identifier without changing scraping behaviour.
- **Pinned, proxy-free outbound fetches.** Feed, sitemap, article-page and image URLs are checked for loopback/private/link-local/metadata hosts (including IPv4-mapped IPv6 forms, expanded or hex) and then fetched through an agent whose DNS lookup validates every answer and pins the socket to the checked address. Ambient `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` settings are deliberately ignored (`proxy: false`): a proxy would resolve the feed-controlled hostname itself and bypass that validation. Redirects are followed manually (max 5 hops) and every `Location` is re-validated before the next request, so a redirect to a private literal is rejected before any connection. Use direct egress; a proxy-aware fetch path would need its own destination validation.

**Known limitations:** URL canonicalization is unchanged (scheme/`www`/AMP variants can still create duplicate rows); only the latest Atom entries per video channel are refreshed (videos pushed out of the feed are not revisited); sitemap archive rows start with an empty `category` (topics derive from categories, so they stay `other`/empty until tagged) and recently seen rows refresh headline/summary/feed body only when the stored body came from the feed (page bodies are preserved).

## Data quality and provenance

Every stored date and body records **why** it has the value it does, so bad publisher markup cannot silently poison the sellable feed.

**Date provenance.** `pubDate` (articles) and `publishedAt` (videos) carry a source: `published` (trusted), `clamped` (an implausible date was adjusted), or `missing` (no usable date). The publisher's original string is retained in `pubDateRaw`/`publishedAtRaw`. Parsing never throws:

- blank or unparseable → stored as the ingestion time, flagged `missing`;
- more than **24 hours in the future** → clamped to `now`, flagged `clamped`;
- more than **10 years old** → clamped to the 10-year floor, flagged `clamped`.

**Sellable feeds exclude undated rows.** `/v1/news` and `/v1/videos` filter out rows whose date source is `missing`, so customers never see an item the pipeline knows is undated. The legacy `/api/news` and `/api/videos` routes **do** include them because the app's legacy/single-story paths need every article. (Rows created before this change predate the flag — see Known gaps.)

**Content provenance.** `contentSource` is `page` (body fetched from the article page), `feed` (body came from the feed payload), or `empty` (no body found); legacy rows may be `null` (unknown) or the older `summary` marker. `contentAttempts` and `lastContentAttemptAt` track failed extraction attempts. Sitemap ingestion no longer fabricates a body from the summary — a page with no extractable paragraphs is stored as `paragraphs: []` with `contentSource: 'empty'`, and a non-empty body is never overwritten.

**Bounded repair.** Existing feed-seen rows with an empty body are repaired inline during the feed pass, and a sweep after the feeds retries up to **5 articles per run**, **3 attempts each**, within a 60 s budget and the run deadline (pending rows wait for the next hourly run).

**Monitoring counters.** `/api/stats` (and `/v1/stats`) include `articles.missing_date`, `articles.empty_content` (rows whose `contentSource` is `empty` or the legacy `summary`) and `videos.missing_date`. Articles and videos also have an `updatedAt` timestamp now.

**Canonical topics and subject tags.** Publisher tags stay in `category` for backward compatibility; ingestion also derives normalized `topics` slugs (`politics`, `business`, `sports`, `health`, `education`, `justice`, `culture`, `environment`, `technology`, `world`, `opinion`, `society`, `religion`, `news`, `other`) via `src/config/taxonomy.ts` and persists derived `teams` follow ids. `/v1/news`, `/v1/videos`, `/api/news` and `/api/videos` accept an optional `topic` filter (`400` for unknown names); `/v1` payloads include `topics` and `teams`, and `/v1/videos` adds `is_short`. Existing rows start with empty arrays after the `20261221140000_taxonomy_topics` / `20261221150000_teams_and_video_refresh` migrations; run `npm run enrichment:backfill` once after deploying (alias `topics:backfill`; idempotent; `-- --dry-run` previews counts).

**Retention and takedown.** `Article`/`Video` rows are kept indefinitely (no automatic hard deletion). Operator takedowns use the additive `archivedAt`/`archiveReason` soft archive (`npm run content:archive|content:restore|content:list-archived`): archived rows disappear from every API and stats active counts while staying in the DB as dedupe/ID memory, and ingestion skips refreshing/repairing them. `/api/stats` exposes `articles.archived`/`videos.archived`; operational housekeeping prunes `ApiKeyUsage` rows older than `API_KEY_USAGE_RETENTION_DAYS` (default 365) during the hourly cycle and drops stale cache/source-health entries. See [docs/RETENTION.md](docs/RETENTION.md) for policy, takedown workflow and deferred hard-purge safeguards.

**Known gaps:** legacy rows keep `contentSource: null` and an assumed `published` date source (there is no historical re-parse/backfill, so pre-existing undated rows are still served by `/v1` until re-ingested); existing videos pushed out of a channel's latest Atom window are not retro-repaired and video transcripts/captions are not ingested; undated rows are hidden from `/v1` rather than moved to a quarantine table; there is no admin tooling for provenance review/repair; and date accuracy still depends on publisher markup.

## Scripts

| Command                         | Purpose                                                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `npm run build`                 | Compile TypeScript to `dist/` (`tsc -p tsconfig.build.json`)                                                                     |
| `npm run dev`                   | Start the API with watch/reload (`tsx watch src/server.ts`)                                                                      |
| `npm run dev:all`               | Run ingestion once, then start the API (`tsx src/index.ts`)                                                                      |
| `npm start`                     | Start the compiled API (`node dist/server.js`)                                                                                   |
| `npm run scrape`                | Run one ingestion cycle and exit (`tsx src/scrape.ts`)                                                                           |
| `npm run sources:check`         | Validate configured feeds, channels, sitemaps and news selectors ([docs](docs/SOURCES.md))                                       |
| `npm run enrichment:backfill`   | Recompute canonical `topics` and persisted `teams` from stored rows (batch, idempotent; `-- --dry-run`); alias `topics:backfill` |
| `npm run content:archive`       | Soft-archive/takedown a row (`--type article\|video --id <n> --reason <text> [--dry-run]`)                                       |
| `npm run content:restore`       | Restore an archived row (`--type article\|video --id <n> [--dry-run]`)                                                           |
| `npm run content:list-archived` | List archived rows (`[--type article\|video] [--limit <n>]`)                                                                     |
| `npm test`                      | Run the Vitest unit suite once (`vitest run`)                                                                                    |
| `npm run test:coverage`         | Unit suite with V8 coverage; enforces the configured thresholds (used in CI)                                                     |
| `npm run typecheck`             | Typecheck the project (`tsc --noEmit`)                                                                                           |
| `npm run lint`                  | oxlint then Prettier check (`oxlint src` + `prettier --check "src/**/*.ts"`)                                                     |
| `npm run lint:oxlint`           | oxlint only (correctness + no-unused-vars/prefer-const/no-explicit-any)                                                          |
| `npm run lint:fix`              | oxlint `--fix` followed by Prettier `--write`                                                                                    |
| `npm run format`                | Prettier write on `src/`                                                                                                         |
| `npm run db:push`               | Push the Prisma schema without migrations (local/dev only)                                                                       |
| `npm run db:migrate:deploy`     | Apply committed migrations (`prisma migrate deploy`)                                                                             |
| `npm run db:baseline`           | Mark the baseline migration as applied (existing databases only)                                                                 |
| `npm run keys:create`           | Create a customer API key (`-- --name "<customer>" --scopes v1:read [--expires-at ISO]`)                                         |
| `npm run keys:list`             | List customer keys, scopes, status and today's request count                                                                     |
| `npm run keys:revoke`           | Revoke a customer key (`-- --id <n>`)                                                                                            |
| `npm run test:integration`      | Real-Postgres integration suite (needs a disposable `DATABASE_URL`)                                                              |

## Testing

Two suites, split by whether they need a database:

- **Unit suite — `npm test` / `npm run test:coverage`** (`vitest run [--coverage]`). Database-free and fast: every Prisma call is mocked. This is what the pre-push hook and the CI `test` job run, and it stays that way — `vitest.config.mts` explicitly excludes `src/__tests__/integration/`.
- **Real-Postgres integration suite — `npm run test:integration`** (`vitest run --config vitest.integration.config.mts`). Runs against a live PostgreSQL database to exercise what mocked tests cannot: the committed migrations (`prisma migrate deploy`), pagination/keyset over duplicate dates, `q`/category/`from`–`to` filters as real SQL, missing-date provenance exclusion on `/v1/*` vs inclusion on legacy `/api/*`, customer API-key scopes + usage metering, `/api/stats` provenance counters, and `Article.link` uniqueness.

  CI runs this automatically in the `integration` job against a `postgres:16` service container. To run it locally, use a **disposable** database (the suite truncates `Article`, `Video`, `ApiKey` and `ApiKeyUsage` before every test — never point it at production):

  ```bash
  # any empty/disposable database works; the example matches the CI service
  # (CI uses passwordless trust auth inside its throwaway service container)
  export DATABASE_URL="postgresql://postgres@localhost:5432/slnews_test"
  npx prisma migrate deploy
  npm run test:integration
  ```

  Without `DATABASE_URL` the suite skips cleanly (`9 skipped`, exit 0), so local unit runs never require a database. The integration suite is a representative slice of the HTTP/SQL surface, not a replacement for the unit suite.

**Coverage is enforced in CI.** The `test` job runs `npm run test:coverage` (@vitest/coverage-v8, lcov + text in `coverage/`, which is gitignored), with thresholds **lines 90, statements 89, functions 92, branches 83** — measured on the unit suite at 92.89% lines / 91.73% statements / 94.23% functions / 86.37% branches, so the gates sit just below current coverage. Coverage is unit-suite only (the integration suite is excluded); a regression below a threshold fails the build.

## Lint tooling

The repo lints with **[oxlint](https://oxc.rs)** followed by Prettier — not ESLint. ESLint/typescript-eslint cannot run here: this repo uses **TypeScript 7** (the native `tsgo` compiler, which has no JS compiler API), and typescript-eslint 8.x hard-fails with _"does not support TS 7.0"_. [typescript-eslint issue #10940](https://github.com/typescript-eslint/typescript-eslint/issues/10940) tracks TS7 support.

- `npm run lint` runs `oxlint src` (correctness category plus `no-unused-vars`, `prefer-const`, `typescript/no-explicit-any`) and then `prettier --check "src/**/*.ts"`.
- `npm run lint:oxlint` runs only the oxlint pass; `npm run lint:fix` applies `oxlint --fix` then Prettier `--write`.
- Configuration lives in `.oxlintrc.json` (`dist/`, `coverage/`, `node_modules/` ignored). Prettier remains the formatter.

## Environment variables

| Variable                       | Required                                         | Default                                                 | Purpose                                                                                                                                |
| ------------------------------ | ------------------------------------------------ | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | Yes                                              | —                                                       | PostgreSQL connection string (Neon in production)                                                                                      |
| `API_KEY`                      | One of `API_KEY`/`BETTER_AUTH_URL` in production | —                                                       | Static bearer key. In production the server fails fast at boot without it or `BETTER_AUTH_URL`                                         |
| `PORT`                         | No                                               | `3000`                                                  | HTTP port                                                                                                                              |
| `NODE_ENV`                     | No                                               | `development`                                           | `production` enables JSON logs and production behavior                                                                                 |
| `LOG_LEVEL`                    | No                                               | `info` (prod) / `debug`                                 | Pino log level                                                                                                                         |
| `CORS_ORIGIN`                  | No                                               | salonedaily + legacy site origins (prod); `*` elsewhere | Allowed browser origin(s); comma-separated, or `*` for any origin                                                                      |
| `BETTER_AUTH_URL`              | One of `API_KEY`/`BETTER_AUTH_URL` in production | `https://sl-news.vercel.app` in production              | Better Auth base URL; enables session-JWT auth alongside `API_KEY` and is the issuer/audience. Override when the public origin changes |
| `BETTER_AUTH_JWKS_URL`         | No                                               | `${BETTER_AUTH_URL}/api/auth/jwks`                      | Optional JWKS endpoint override for Better Auth session JWTs                                                                           |
| `STATIC_KEY_SCOPES`            | No                                               | `internal:read,v1:read`                                 | Scopes granted to the static `API_KEY` (narrow in production)                                                                          |
| `BETTER_AUTH_SCOPES`           | No                                               | `internal:read,v1:read`                                 | Scopes granted to verified Better Auth session JWTs (narrow in production)                                                             |
| `API_KEY_CACHE_TTL_MS`         | No                                               | `30000` (30 s)                                          | Customer-key verification cache TTL; bounds revocation/scope-change lag                                                                |
| `TRUST_PROXY_HOPS`             | No                                               | `1`                                                     | Reverse-proxy hops trusted for `X-Forwarded-For`                                                                                       |
| `RATE_LIMIT_MAX`               | No                                               | `100`                                                   | Max API requests per window per caller                                                                                                 |
| `RATE_LIMIT_WINDOW_MS`         | No                                               | `900000` (15 min)                                       | Rate-limit window shared by the API and docs limiters                                                                                  |
| `DOCS_RATE_LIMIT_MAX`          | No                                               | `300`                                                   | Max `/docs` + `/v1/docs` requests per window (separate budget)                                                                         |
| `VIDEO_SYNC_COOLDOWN_MS`       | No                                               | `30000` (30 s)                                          | Cooldown after `POST /api/videos/sync`; `0` disables it                                                                                |
| `FRESHNESS_MAX_AGE_MS`         | No                                               | `7200000` (2 h)                                         | Ingestion lag above which `/api/stats` marks a feed `stale`                                                                            |
| `INGESTION_DEADLINE_MS`        | No                                               | `2700000` (45 min)                                      | Wall-clock budget per ingestion cycle; stops starting new work when reached                                                            |
| `SCRAPER_USER_AGENT`           | No                                               | browser-like Chrome UA                                  | User-Agent override for all scraper HTTP requests                                                                                      |
| `SCRAPER_REQUEST_DELAY_MS`     | No                                               | `1000` (1 s)                                            | Minimum spacing between request starts to the same host; `0` disables pacing                                                           |
| `API_KEY_USAGE_RETENTION_DAYS` | No                                               | `365` (day)                                             | Days of per-key daily usage counters kept; older rows pruned hourly (`0` disables)                                                     |
| `SCRAPER_CONCURRENCY`          | No                                               | `2`                                                     | Max concurrent article-page workers per feed and concurrent video channels (minimum 1)                                                 |
| `ALERT_WEBHOOK_URL`            | No                                               | unset (disabled)                                        | Optional Slack/Discord-compatible webhook for failed, deadline-truncated or all-video-failed scrape runs                               |

## Deploy to Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/anselmeM/SLNewsAPIScapper)

`render.yaml` is the source of truth. It provisions two services:

- **`sl-news-api`** (web): builds with `npm ci --include=dev && npx prisma migrate deploy && npm run build`, starts with `node dist/server.js`, health-checks `/api/health` (liveness), and deploys only after GitHub checks pass (`autoDeployTrigger: checksPass`).
- **`sl-news-scraper`** (cron): hourly (`0 * * * *`), runs `node dist/scrape.js`; each run is bounded by `INGESTION_DEADLINE_MS` (default 45 min) and resumes pending work next cycle.

Setup:

1. Click the button above, or on Render choose **New → Blueprint** and connect this repo.
2. Provide `DATABASE_URL` and `API_KEY` when prompted. The Blueprint sets the public `CORS_ORIGIN` (`https://salonedaily.sl,https://sl-news.vercel.app`) and `BETTER_AUTH_URL` (`https://sl-news.vercel.app` until the custom domain is live); keep them in sync with the Vercel origin when D2 resolves. Optional values: `BETTER_AUTH_JWKS_URL` (JWKS override), `STATIC_KEY_SCOPES`, `BETTER_AUTH_SCOPES`, `API_KEY_CACHE_TTL_MS`, `FRESHNESS_MAX_AGE_MS`, `INGESTION_DEADLINE_MS`, `VIDEO_SYNC_COOLDOWN_MS`, `DOCS_RATE_LIMIT_MAX`, `SCRAPER_USER_AGENT`, `SCRAPER_REQUEST_DELAY_MS`, `SCRAPER_CONCURRENCY`, `API_KEY_USAGE_RETENTION_DAYS`, `ALERT_WEBHOOK_URL`. **Production needs at least one of `API_KEY` or `BETTER_AUTH_URL`**: the server fails fast at boot without either, and serves 401 instead of 500 when a credential is missing or invalid. The scrape worker still runs without API credentials.
3. **The cron service needs a paid plan.** Render does not offer free cron jobs; the blueprint uses `plan: starter` (smallest paid plan). The web service can stay on the free plan, which spins down after inactivity.
4. Deploy. The web build applies committed migrations with `prisma migrate deploy` before compiling.

> **CRITICAL — one-time step for an EXISTING database.** If your database already has the `Article`/`Video` tables (created by the old `prisma db push` workflow), run this **once** against that database **before** the first deploy that runs `prisma migrate deploy`:
>
> ```bash
> # with DATABASE_URL pointing at the existing production database
> npm run db:baseline
> ```
>
> `db:baseline` marks the `20261020120000_init` migration as already applied without running its SQL. Skipping it makes `prisma migrate deploy` fail with **P3005** ("database schema is not empty") and the deploy stops. Fresh/empty databases need **no** baseline — the migration creates the schema.

### Upgrading an existing deployment

1. Set `DATABASE_URL` to the existing database (locally or in a one-off Render shell).
2. Run `npm run db:baseline` once. It only records the baseline migration as applied; it does not modify data.
3. Deploy normally. Every later deploy applies only new migrations via `prisma migrate deploy`.

If you run `db:baseline` against a database on which the baseline SQL was never applied, later migrations will fail — only baseline databases created by the old `db:push` workflow.

### Customer API keys in production

- The `20261021120000_api_keys` migration creates `ApiKey` and `ApiKeyUsage`. The web build applies it with `prisma migrate deploy` like any other migration (an existing database still needs its one-time baseline first).
- Run the admin CLI with `DATABASE_URL` pointing at the production database (locally or in a one-off Render shell/job): `npm run keys:create -- --name "Acme News" --scopes v1:read`, then `npm run keys:list` / `npm run keys:revoke -- --id <n>`.
- Static `API_KEY`, Better Auth session JWT and customer-key behaviour are unchanged by this migration. A **DB-keys-only** deployment is not supported: the server requires at least one of `API_KEY` / `BETTER_AUTH_URL` and fails fast at boot without them.

### Docker (optional)

The repo ships a multi-stage `Dockerfile` and a `.dockerignore` (so the host `node_modules`, `.git`, `.env*`, and docs never enter the build context):

```bash
docker build -t sl-news-api .
docker run --rm -p 3000:3000 --env-file .env sl-news-api
```

The image runs as a non-root user with `NODE_ENV=production`, and `/docs` resolves the OpenAPI spec from the compiled `dist/routes/*.js` in the image.

## Operations

- **Startup validation.** `src/config/env.ts` validates the environment **before any socket is opened** and exits `1` on hard errors: missing `DATABASE_URL`, invalid `NODE_ENV` (must be `development`/`test`/`production`), invalid `PORT` (integer 1–65535), or production without either `API_KEY` or `BETTER_AUTH_URL` for the HTTP server. Malformed numeric tunables (`RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`, `TRUST_PROXY_HOPS`, `API_KEY_CACHE_TTL_MS`, `DOCS_RATE_LIMIT_MAX`, `VIDEO_SYNC_COOLDOWN_MS`, `INGESTION_DEADLINE_MS`, `FRESHNESS_MAX_AGE_MS`) and a production `CORS_ORIGIN` left unset are **warnings** — the built-in defaults are used. The scrape worker (`npm run scrape`) and `--scrape-only` intentionally validate without requiring API credentials because they never serve HTTP. Request-time auth fails closed (401 invalid credential, 403 scope, 503 verification unavailable, 500 when no credential source is configured).
- **Graceful shutdown.** On `SIGTERM`/`SIGINT` the server stops accepting connections and drains idle ones, then disconnects Prisma and exits `0`. A 10 s force-exit fallback is `unref()`ed and cleared on the graceful path, duplicate signals are ignored, and a failed Prisma disconnect still exits `0` (logged as an error). The handler is exported as `createShutdownHandler` and unit-tested.
- **Fatal errors.** `unhandledRejection` and `uncaughtException` are logged (name/message/stack, no request bodies or credentials) and exit `1` instead of leaving a half-alive process that the platform keeps routing traffic to.
- **CORS.** `CORS_ORIGIN` accepts a comma-separated allowlist. Unset, production falls back to `https://salonedaily.sl` and `https://sl-news.vercel.app` (never a wildcard) and logs **one warning** telling the operator to pin the value; development/test fall back to `*`. Set `CORS_ORIGIN` explicitly in production.
- **Logging.** Production logs are JSON (pino); `pino-pretty` is a **devDependency** used only for local development and is never loaded in production (it is not needed at runtime).

## Repository hygiene

- **License:** MIT — see [LICENSE](LICENSE).
- **Line endings:** `.gitattributes` sets `* text=auto` so text files are normalized to LF in the repository (checkouts still honour `core.autocrlf` on Windows). Binary assets (images, fonts) are marked `binary`, and `*.patch` is `-text` so the Salone Daily app patch stays byte-for-byte.
- **Local formatting:** `.prettierrc` uses `endOfLine: auto`, so the CRLF working tree on Windows does not break `npm run lint`.

## CI

`.github/workflows/ci.yml` runs on pushes to `master`/`main` and on pull requests:

- `lint-and-typecheck` — Prisma validate, `npm run lint` (oxlint + Prettier), `tsc --noEmit`
- `test` — Vitest unit suite with enforced coverage thresholds (`npm run test:coverage`; database-free, integration suite excluded)
- `integration` — real-Postgres integration suite against a `postgres:16` service container (applies migrations, then runs `npm run test:integration`)
- `build` — `npm run build` (no database needed)
- `docker` — image build on pull requests only
- `audit` — `npm audit --omit=dev --audit-level=high`

All jobs run with `contents: read`, per-job timeouts, and workflow-level `concurrency` with `cancel-in-progress`. Render's `autoDeployTrigger: checksPass` means `master` only deploys after these checks are green.

**Supply chain:** every third-party action is pinned to a full commit SHA with the release in a comment (`actions/checkout@v4.4.0`, `actions/setup-node@v4.4.0`, `docker/setup-buildx-action@v3.12.0`, `docker/build-push-action@v6.19.2`). `.github/dependabot.yml` watches the `github-actions` ecosystem weekly (max 5 open PRs, `chore(ci):` prefix) and rewrites the pinned SHA — no floating tags are used.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 SLNews Scraper API contributors.
