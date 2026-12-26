# AGENTS.md — standing instructions for AI agents

You are operating the **SLNews Scraper API** (`SLNewsAPIScapper`): a Render-deployed
news scraper and API. Follow the senior-dev git/GitHub model below. These rules are
non-negotiable; when in doubt, ask.

## Golden rules

1. **NEVER push to `master` directly.** Every change lands via a feature branch + PR.
   `master` is protected with required checks `lint-and-typecheck`, `test`, `audit`
   (`enforce_admins` is on). The local Husky `pre-push` hook also rejects pushes to
   `master` and runs the test suite. Bypassing it with `--no-verify` is only
   allowed in a documented emergency.
2. **Conventional Commits**, one logical change per commit (atomic), subject ≤ 72
   chars, body explains WHY not what. Types: `feat:` `fix:` `refactor:` `perf:`
   `test:` `docs:` `ci:` `chore:` `security:` `revert:` (enforced by commitlint).
3. **The gates are local hooks + CI + PR discipline**: `lint-and-typecheck`,
   `test` (coverage thresholds), `integration`, `build`, `docker` (PRs), `audit`
   must be green before merge. Run checks locally first: `npm run lint`,
   `npm run typecheck`, `npm run test:coverage` (`npm test` is the fast DB-free
   equivalent).
4. **Never rewrite pushed/shared history.** Rebase/squash only on your own
   unpushed branch; if a force-push is unavoidable use `--force-with-lease`.
5. **No secrets in code.** `DATABASE_URL`, `API_KEY` live in environment settings.
   Customer API keys are stored only as SHA-256 hashes (`ApiKey.keyHash`); never
   log or print raw keys/tokens, and never commit a generated `slk_...` key.
6. Recovery first: `git reflog` (90-day undo), backup branch before risky
   operations, `git revert` (never history-rewrite) to roll back `master`.

## The workflow (feature branch → PR)

```bash
git switch master && git pull
git switch -c <type>/<desc>        # feat/ fix/ chore/ docs/ refactor/...
# ...atomic conventional commits...
npm run lint && npm run typecheck && npm run test:coverage
git push -u origin <type>/<desc>
gh pr create --base master --head <type>/<desc>
# wait for CI, then: gh pr merge --squash --delete-branch
```

Standard push flow: `bash "C:\Users\amotc\.agents\skills\git-pushing\scripts\smart_commit.sh" "type(scope): msg"`
(its `git add .` is safe — `.reasonix/`, `reasonix.toml`, `*.patch` are gitignored).

## Repository map

- `src/index.ts` / `src/server.ts` — Express app: auth (`requireAuthentication` +
  `requireScopes`: static key, Better Auth JWT, or DB customer key; scope-guarded),
  per-credential/IP API rate limiter (health, readiness **and** docs paths
  exempt) plus a separate docs-UI limiter (`DOCS_RATE_LIMIT_MAX`); CORS from
  `resolveCorsOrigin` (the unset-production wildcard warning is emitted once by
  `assertRuntimeEnv`), helmet, JSON 404, terminal error handler, pino-http
  logging with credential redaction, graceful shutdown
  (`createShutdownHandler`: drains idle connections, unref'd force-exit timer,
  duplicate signals ignored) and fatal `unhandledRejection`/`uncaughtException`
  handlers. Boot-time env validation (`assertRuntimeEnv`) runs before `listen()`.
  Production logs are JSON; `pino-pretty` is dev-only.
- `src/auth/` — `requireAuthentication.ts` (static `API_KEY`, optional Better Auth
  session JWT, and `slk_`-prefixed DB customer keys; fails closed with 500 when
  neither static key nor `BETTER_AUTH_URL` is configured), `authorize.ts` (scope guard:
  `v1:read` on `/v1/*`, `internal:read` on the legacy `/api/*` surface; 403
  names the missing scope in `required_scope`), `apiKeys.ts` (SHA-256 hashing,
  cached verification, per-UTC-day usage metering), `betterAuth.ts` (Better Auth
  JWT verification via remote JWKS, issuer/audience checks).
- `src/scripts/api-keys.ts` — customer API key admin via
  `npm run keys:create -- --name "<customer>" --scopes v1:read [--expires-at ISO]`,
  `npm run keys:list`, `npm run keys:revoke -- --id <n>`; needs `DATABASE_URL`,
  stores only SHA-256 hashes, and prints the raw `slk_...` key once.
- `src/routes/news.ts` — legacy `/api/news` (FULL TEXT — app-internal path); still
  serves rows with `pubDateSource: 'missing'`, unlike the sellable `/v1` feed.
- `src/routes/v1.ts` — `/v1/news` business contract: **metadata + summary ONLY,
  never `paragraphs`** (`ARTICLE_META_SELECT`). `{ data, meta }` envelope. Excludes
  `pubDateSource: 'missing'` rows from the sellable feed.
- `src/routes/videos.ts` / `src/routes/v1-videos.ts` — `/api/videos` (internal)
  and `/v1/videos` (sellable metadata contract, excludes
  `publishedAtSource: 'missing'`), plus `POST /api/videos/sync` with an in-process
  overlap lock (`409`) and `VIDEO_SYNC_COOLDOWN_MS` cooldown (`429` +
  `Retry-After`/`retry_after_seconds`).
- `src/routes/stats.ts` — `/api/stats` and `/v1/stats` aggregate counts/freshness
  plus data-quality counters (`articles.missing_date`, `articles.empty_content`,
  `videos.missing_date`).
- `src/services/scraper.ts` — stable ingestion facade; the bounded phases live
  under `src/services/ingestion/`: `run` (deadline, shared budgets,
  orchestration), `feed` (RSS pass, dedupe, inline metadata/content backfill),
  `backfill` (image sweep and empty-content repair sweep), `sitemap` (Telegraph
  fallback) and `content` (page extraction plus `finalizeImageUrl`).
- `src/services/image-pipeline.ts` — image probe/fingerprint: PNG/JPEG/GIF/WebP
  dimensions, chrome filtering, cache-busting fingerprints, and SSRF-guard
  rejection (an unsafe URL is never stored or served). `image-metrics.ts` tracks
  backfill stats and stuck-backlog alerts.
- `src/services/video-scraper.ts` — YouTube feed ingestion with date provenance.
- `src/utils/` — `http.ts` (retry/backoff over the pinned fetch), `safe-url.ts`
  (SSRF URL guard and IPv4/IPv6 classification: loopback, private, ULA,
  link-local, site-local, multicast, IPv4-mapped/compatible/translated,
  6to4/NAT64), `safe-fetch.ts` (DNS-pinned agents, validated redirect following,
  `all`-address lookup for Node's autoSelectFamily), `query.ts` (pagination/
  search/date parsing, strict ISO calendar validation), `listFilters.ts` (shared
  `parseListFilters` + `buildArticleWhere`/`buildVideoWhere` + `/v1` metadata
  mappers used by all four list routes), `dates.ts` (`parsePublishedDate` →
  `{ date, source, raw }`, never throws), `url.ts` (link normalization).
- `src/config/` — sources, video sources, Swagger (`swagger.ts` falls back to
  `dist/routes/*.js` so `/docs` works in the Docker image), and `env.ts`
  (fail-fast boot validation: missing `DATABASE_URL`, invalid `NODE_ENV`/`PORT`,
  and production without `API_KEY`/`BETTER_AUTH_URL` are errors; malformed numeric tunables
  and an unset production `CORS_ORIGIN` warn; the scrape worker and
  `--scrape-only` validate without requiring API credentials).
- `prisma/schema.prisma` — `Article`/`Video`/`ApiKey`/`ApiKeyUsage` models on
  Prisma 7 with `@prisma/adapter-pg`. Migration
  `20261021130000_date_content_provenance` adds date/content provenance
  (`pubDateSource`/`publishedAtSource`, `pubDateRaw`/`publishedAtRaw`,
  `contentSource`, `contentAttempts`, `lastContentAttemptAt`) and `updatedAt`;
  other migrations: `20261020120000_init` (baseline),
  `20261021000000_search_indexes`, `20261021120000_api_keys`. Deploy with
  `npm run db:migrate:deploy`, and run `npm run db:baseline` **once** against a
  pre-existing `db:push` database before the first migrate-deploy.
- `.husky/` — pre-commit (lint-staged), commit-msg (commitlint), pre-push
  (blocks master + runs tests). `docs/GIT-WORKFLOW.md` — full workflow doc.
- `docs/CODEBASE-AUDIT.md` — audit findings and implementation status.
- `.github/workflows/ci.yml` — CI (`lint-and-typecheck` = oxlint + Prettier +
  typecheck, `test` with enforced coverage thresholds, `integration` with a
  `postgres:16` service, `build`, `docker-on-PR`, `audit`);
  `.github/PULL_REQUEST_TEMPLATE.md`. All third-party actions are pinned to full
  commit SHAs, and `.github/dependabot.yml` updates them weekly (`github-actions`,
  limit 5, `chore(ci)`). Lint is **oxlint + Prettier** — ESLint/typescript-eslint
  8.x cannot run under TypeScript 7 (no JS compiler API;
  typescript-eslint#10940 tracks support). `Dockerfile` + `.dockerignore` —
  optional container path. `LICENSE` (MIT), `.gitattributes` (`* text=auto`,
  binary patterns, `*.patch -text`), and `.nvmrc` (Node 22 — `engines` requires
  Node `>= 22.12.0`). `pino-pretty` is a devDependency (production logging is JSON).

## Business rules (do not violate)

- The scraper API is a future **sellable data product**; the Salone Daily app
  (sibling checkout `..\SLNews-App`) is "customer #1", and `..\SLNews-Web` is the
  Next.js/Prisma web and mobile-sync host. Keep the services and their databases
  separate - never consolidate.
- **Link + summary + preview-image model (locked in):** `/v1/news` sells metadata
  only (id, title, summary, source, category, url, preview `image_url`,
  published_at). Full article text stays internal via legacy `/api/news`. The
  Salone Daily app prefers `/v1/news` and falls back to `/api/news` only when an
  older deployment answers with `404`; single-story fetches use `/api/news/:id`.
  Do not expose `/api/*` to paying customers.
- The app and web repos are sibling checkouts in this workspace; keep each repo's
  own gates, protected-branch workflow, and write scopes. A change spanning repos
  needs explicit scope in both.

## Environment notes

- Windows + `core.autocrlf=true`: working tree files are CRLF. `.prettierrc` has
  `endOfLine: auto` — never remove it or `npm run lint` breaks locally.
- Node.js **>= 22.12**. Local TS execution uses **tsx** (`tsx watch` for the
  server, `tsx src/scrape.ts` for ingestion); `ts-node` is gone — it is
  incompatible with TypeScript 7 (no JS compiler API). Do not reintroduce it.
- Docker is unavailable on this machine; use npm scripts + Vercel CLI. Tests are
  vitest one-shot (`npm test` = `vitest run`).
- Lint is **oxlint + Prettier** (`npm run lint`; `lint:fix` applies both). ESLint
  cannot run under TypeScript 7 — do not add `typescript-eslint`.
- `npm run test:coverage` enforces the CI coverage thresholds (lines 90 /
  statements 89 / functions 92 / branches 83); the unit suite is DB-free.
- Customer-key admin runs via `npm run keys:create|keys:list|keys:revoke` (tsx) and
  needs `DATABASE_URL`; key verification is cached (`API_KEY_CACHE_TTL_MS`, default
  30 s), so revocation/scope changes take up to that long per instance.
- `npm run lint`, `npm run typecheck`, `npm run test:coverage` must pass before any
  commit (`npm test` is the fast DB-free subset).
