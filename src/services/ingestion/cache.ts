import logger from '../../logger.js';
import { getRuntimeState, putRuntimeState } from '../runtime-state.js';
import { responseHeader } from '../../utils/http.js';
import { SIERRA_LEONE_SOURCES } from '../../config/sources.js';
import { SIERRA_LEONE_SITEMAP_SOURCES, SITEMAP_MAX_PAGES } from '../../config/sitemap-sources.js';

export const INGESTION_CACHE_KEY = 'ingestion_cache';

/** HTTP cache validators remembered for a feed or sitemap page URL. */
export interface HttpValidator {
  etag: string | null;
  lastModified: string | null;
}

/** Persisted sitemap progress for archive backfill across hourly runs. */
export interface SitemapCursorState {
  /** Highest `<lastmod>` (epoch ms) seen on page 1 so far. */
  newest_lastmod: number | null;
  /** Next archive page to inspect; advances until the sitemap ends. */
  archive_page: number;
  /** True once the numbered archive has reached 404/410/empty/or the cap. */
  archive_complete: boolean;
}

export interface IngestionCacheState {
  validators: Record<string, HttpValidator>;
  sitemaps: Record<string, SitemapCursorState>;
}

export function createIngestionCacheState(): IngestionCacheState {
  return { validators: {}, sitemaps: {} };
}

/** Validates stored JSON, dropping malformed entries instead of failing a run. */
export function normalizeIngestionCacheState(raw: unknown): IngestionCacheState {
  const state = createIngestionCacheState();
  if (!raw || typeof raw !== 'object') return state;
  const record = raw as { validators?: unknown; sitemaps?: unknown };

  if (record.validators && typeof record.validators === 'object') {
    for (const [url, value] of Object.entries(record.validators as Record<string, unknown>)) {
      if (!url || !value || typeof value !== 'object') continue;
      const candidate = value as Partial<Record<keyof HttpValidator, unknown>>;
      const etag = typeof candidate.etag === 'string' && candidate.etag.trim() ? candidate.etag.trim() : null;
      const lastModified =
        typeof candidate.lastModified === 'string' && candidate.lastModified.trim()
          ? candidate.lastModified.trim()
          : null;
      if (etag || lastModified) state.validators[url] = { etag, lastModified };
    }
  }

  if (record.sitemaps && typeof record.sitemaps === 'object') {
    for (const [name, value] of Object.entries(record.sitemaps as Record<string, unknown>)) {
      if (!name || !value || typeof value !== 'object') continue;
      const candidate = value as Partial<Record<keyof SitemapCursorState, unknown>>;
      const archivePage =
        typeof candidate.archive_page === 'number' &&
        Number.isInteger(candidate.archive_page) &&
        candidate.archive_page >= 1
          ? candidate.archive_page
          : 1;
      const newestLastmod =
        typeof candidate.newest_lastmod === 'number' && Number.isFinite(candidate.newest_lastmod)
          ? candidate.newest_lastmod
          : null;
      state.sitemaps[name] = {
        newest_lastmod: newestLastmod,
        archive_page: archivePage,
        archive_complete: candidate.archive_complete === true,
      };
    }
  }
  return state;
}

export async function loadIngestionCache(): Promise<IngestionCacheState> {
  return normalizeIngestionCacheState(await getRuntimeState<unknown>(INGESTION_CACHE_KEY));
}

export async function saveIngestionCache(state: IngestionCacheState): Promise<void> {
  try {
    await putRuntimeState(INGESTION_CACHE_KEY, state);
  } catch (error) {
    logger.warn({ error }, 'Failed to persist ingestion cache state');
  }
}

/** Conditional request headers for a remembered validator. */
export function conditionalHeaders(validator: HttpValidator | undefined): Record<string, string> {
  if (!validator) return {};
  const headers: Record<string, string> = {};
  if (validator.etag) headers['If-None-Match'] = validator.etag;
  if (validator.lastModified) headers['If-Modified-Since'] = validator.lastModified;
  return headers;
}

/** Validator URLs belonging to the currently configured feeds and sitemaps. */
export function activeValidatorUrls(): Set<string> {
  const urls = new Set<string>();
  for (const source of SIERRA_LEONE_SOURCES) urls.add(source.feedUrl);
  for (const source of SIERRA_LEONE_SITEMAP_SOURCES) {
    for (let page = 1; page <= SITEMAP_MAX_PAGES; page += 1) {
      urls.add(`${source.baseUrl}${page}.xml`);
    }
  }
  return urls;
}

/** Drops cached validators and sitemap cursors for sources no longer configured. */
export function pruneIngestionCache(
  cache: IngestionCacheState,
  keepValidatorUrls: Set<string> = activeValidatorUrls(),
): number {
  let removed = 0;
  for (const url of Object.keys(cache.validators)) {
    if (!keepValidatorUrls.has(url)) {
      delete cache.validators[url];
      removed += 1;
    }
  }
  const activeSitemaps = new Set(SIERRA_LEONE_SITEMAP_SOURCES.map((source) => source.name));
  for (const name of Object.keys(cache.sitemaps)) {
    if (!activeSitemaps.has(name)) {
      delete cache.sitemaps[name];
      removed += 1;
    }
  }
  return removed;
}

/** Stores the response validators, or clears them when the server sends none. */
export function rememberValidator(cache: IngestionCacheState, url: string, headers: unknown): void {
  const etag = responseHeader(headers, 'etag');
  const lastModified = responseHeader(headers, 'last-modified');
  if (etag || lastModified) cache.validators[url] = { etag, lastModified };
  else delete cache.validators[url];
}

/**
 * Forgets a remembered validator.
 *
 * Used when a page/feed was not fully processed: keeping the validator would
 * make the next conditional request a 304 and permanently skip the rest.
 */
export function forgetValidator(cache: IngestionCacheState, url: string): void {
  delete cache.validators[url];
}
