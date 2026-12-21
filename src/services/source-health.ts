/**
 * Per-source ingestion health with exponential backoff.
 *
 * A feed that keeps failing should not be hammered every hour: each failure
 * doubles the wait up to an hour, and one success clears the record. State is
 * held in memory here and persisted to `runtime_state` by
 * `source-health-store.ts`; the worker is a fresh Render cron process every
 * run, so persistence is what makes backoff span runs and lets the web service
 * report the same snapshot through /api/stats/sources.
 */
export type SourceKind = 'news' | 'video';

export interface SourceHealthEntry {
  source: string;
  /** News feeds and video channels can share a display name; kind keeps them apart. */
  kind: SourceKind;
  failures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  nextAttemptAt: number;
}

const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;

const entries = new Map<string, SourceHealthEntry>();

function entryKey(source: string, kind: SourceKind): string {
  return `${kind}:${source}`;
}

function sortEntries(a: SourceHealthEntry, b: SourceHealthEntry): number {
  return a.source.localeCompare(b.source) || a.kind.localeCompare(b.kind);
}

export function recordSourceSuccess(source: string, now = Date.now(), kind: SourceKind = 'news'): void {
  entries.set(entryKey(source, kind), {
    source,
    kind,
    failures: 0,
    lastSuccessAt: now,
    lastFailureAt: null,
    lastError: null,
    nextAttemptAt: 0,
  });
}

export function recordSourceFailure(source: string, error: unknown, now = Date.now(), kind: SourceKind = 'news'): void {
  const key = entryKey(source, kind);
  const previous = entries.get(key);
  const failures = (previous?.failures ?? 0) + 1;
  const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
  entries.set(key, {
    source,
    kind,
    failures,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    lastFailureAt: now,
    lastError: error instanceof Error ? error.message : String(error),
    nextAttemptAt: now + backoff,
  });
}

export function shouldSkipSource(source: string, now = Date.now(), kind: SourceKind = 'news'): boolean {
  const entry = entries.get(entryKey(source, kind));
  return entry !== undefined && now < entry.nextAttemptAt;
}

export function sourceHealthSnapshot(now = Date.now()): Array<SourceHealthEntry & { skip: boolean }> {
  return [...entries.values()].map((entry) => ({ ...entry, skip: now < entry.nextAttemptAt })).sort(sortEntries);
}

/** Removes persisted health entries for sources no longer present in config. */
export function pruneSourceHealth(allowedNews: readonly string[], allowedVideos: readonly string[]): number {
  const keep = new Set<string>([
    ...allowedNews.map((source) => entryKey(source, 'news')),
    ...allowedVideos.map((source) => entryKey(source, 'video')),
  ]);
  let removed = 0;
  for (const key of entries.keys()) {
    if (!keep.has(key)) {
      entries.delete(key);
      removed += 1;
    }
  }
  return removed;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Validates/unwraps a persisted snapshot; malformed entries are dropped. */
export function normalizeSourceHealthEntries(raw: unknown): SourceHealthEntry[] {
  if (!Array.isArray(raw)) return [];
  const normalized: SourceHealthEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<Record<keyof SourceHealthEntry, unknown>>;
    if (typeof candidate.source !== 'string' || candidate.source.trim() === '') continue;
    const failures = finiteNumberOrNull(candidate.failures);
    normalized.push({
      source: candidate.source,
      kind: candidate.kind === 'video' ? 'video' : 'news',
      failures: failures !== null && failures >= 0 ? Math.floor(failures) : 0,
      lastSuccessAt: finiteNumberOrNull(candidate.lastSuccessAt),
      lastFailureAt: finiteNumberOrNull(candidate.lastFailureAt),
      lastError: typeof candidate.lastError === 'string' ? candidate.lastError : null,
      nextAttemptAt: finiteNumberOrNull(candidate.nextAttemptAt) ?? 0,
    });
  }
  return normalized.sort(sortEntries);
}

/** Plain snapshot for persistence (without the computed `skip` field). */
export function exportSourceHealth(): SourceHealthEntry[] {
  return [...entries.values()].map((entry) => ({ ...entry })).sort(sortEntries);
}

/** Replaces the in-memory map with a persisted snapshot. */
export function importSourceHealth(raw: unknown): void {
  entries.clear();
  for (const entry of normalizeSourceHealthEntries(raw)) {
    entries.set(entryKey(entry.source, entry.kind), entry);
  }
}

/** Test-only reset. */
export function __resetSourceHealth(): void {
  entries.clear();
}
