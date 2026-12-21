# Content retention, takedown and housekeeping

## Policy

- **Articles and videos are kept indefinitely.** There is no automatic hard
  deletion of `Article` or `Video` rows. The archive powers search, historical
  pagination, customer feeds and sitemap/feed dedupe memory; rows are small
  (images are external URLs, not stored blobs).
- **Takedowns/corrections use soft archive.** `archivedAt` + `archiveReason`
  hide a row from every API (legacy `/api/*`, `/v1/*` and `/v1/public/*`,
  including detail endpoints) while keeping the row, its ID and its URL as
  dedupe memory so feeds/sitemaps do not re-create it.
- **Hard deletion is deferred.** If a contract or legal request requires
  physical deletion, use the future guardrail plan: DB snapshot/backup, a URL
  tombstone/block-list so crawlers cannot re-ingest the story, a guarded
  script, and an audit record. A row must never be hard-deleted while it is
  still referenced by active feed/sitemap cursors without adding a tombstone.

## Soft archive operations

Requires `DATABASE_URL`:

```bash
npm run content:archive -- --type article --id 123 --reason "copyright takedown"
npm run content:archive -- --type video --id 45 --reason "publisher correction" --dry-run
npm run content:list-archived -- --type article
npm run content:restore -- --type article --id 123
```

Behavior:

- All list routes add `archivedAt: null`; detail routes return `404` for
  archived rows.
- `/api/stats` and `/v1/stats` count active rows only and expose
  `articles.archived` / `videos.archived`.
- Feed/sitemap ingestion still sees archived rows as known links and skips
  updating/repairing them; video sync skips refreshing archived videos.
- `npm run enrichment:backfill` skips archived rows by default.
- Restore clears `archivedAt`/`archiveReason`; the row becomes visible again.

## Operational housekeeping

- **API key usage counters (`ApiKeyUsage`)**: rows older than
  `API_KEY_USAGE_RETENTION_DAYS` (default **365**, `0` disables) are deleted by
  the hourly scrape cycle. This only touches daily request counters; keys
  themselves (`ApiKey`) are never deleted by housekeeping.
- **`runtime_state`**: validators for removed feeds/sitemap pages and sitemap
  cursors for removed sitemap sources are pruned when the ingestion cache is
  saved. Source-health entries for removed news/video sources are pruned after
  loading. Operational snapshots (`image_backfill`, `ingestion_last_run`,
  `source_health`) are overwritten each run; the ingestion lease expires
  automatically.
- **Backups/logs**: Neon PITR and Render log retention follow the plan's own
  retention settings.

## Revisit triggers

Re-evaluate retention only if:

- Neon storage or row counts approach a meaningful cost threshold (e.g.
  million-row/scale limits), or
- a legal/contractual retention requirement appears.

At that point, prefer in order: prune heavy `paragraphs` on old rows (keep
metadata/summary/URL), move cold rows to an archive table with tombstones, or
run a backed-up, tenant-aware purge procedure. Never enable blanket automatic
deletion without an explicit retention window and dry-run.
