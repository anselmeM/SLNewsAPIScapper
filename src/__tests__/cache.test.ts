import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db.js', () => ({
  prisma: {
    runtimeState: {
      upsert: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock('../logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

type Mock = ReturnType<typeof vi.fn>;

async function mocks() {
  const { prisma } = await import('../db.js');
  return {
    upsert: prisma.runtimeState.upsert as unknown as Mock,
    findUnique: prisma.runtimeState.findUnique as unknown as Mock,
  };
}

describe('ingestion cache state', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { findUnique } = await mocks();
    findUnique.mockReset().mockResolvedValue(null);
  });

  it('normalizes stored state and drops malformed entries', async () => {
    const { normalizeIngestionCacheState } = await import('../services/ingestion/cache.js');

    expect(normalizeIngestionCacheState(null)).toEqual({ validators: {}, sitemaps: {} });
    expect(
      normalizeIngestionCacheState({
        validators: {
          'https://feed.test/rss': { etag: '"v1"', lastModified: 'Wed, 21 Oct 2026 07:28:00 GMT' },
          'https://feed.test/empty': { etag: '', lastModified: null },
          broken: null,
        },
        sitemaps: {
          Telegraph: { newest_lastmod: 1_700_000_000_000, archive_page: 4, archive_complete: true },
          Bad: { archive_page: -2, newest_lastmod: 'nope', archive_complete: 'yes' },
        },
      }),
    ).toEqual({
      validators: {
        'https://feed.test/rss': { etag: '"v1"', lastModified: 'Wed, 21 Oct 2026 07:28:00 GMT' },
      },
      sitemaps: {
        Telegraph: { newest_lastmod: 1_700_000_000_000, archive_page: 4, archive_complete: true },
        Bad: { newest_lastmod: null, archive_page: 1, archive_complete: false },
      },
    });
  });

  it('loads and persists the cache under ingestion_cache', async () => {
    const { findUnique, upsert } = await mocks();
    findUnique.mockResolvedValueOnce({
      value: {
        validators: { 'https://feed.test/rss': { etag: '"v1"', lastModified: null } },
        sitemaps: { Telegraph: { newest_lastmod: null, archive_page: 2, archive_complete: false } },
      },
    });
    const { loadIngestionCache, saveIngestionCache, INGESTION_CACHE_KEY } =
      await import('../services/ingestion/cache.js');

    const state = await loadIngestionCache();
    expect(findUnique).toHaveBeenCalledWith({ where: { key: INGESTION_CACHE_KEY }, select: { value: true } });
    expect(state.validators['https://feed.test/rss']).toEqual({ etag: '"v1"', lastModified: null });
    expect(state.sitemaps.Telegraph.archive_page).toBe(2);

    state.sitemaps.Telegraph.archive_page = 3;
    await saveIngestionCache(state);
    expect(upsert).toHaveBeenCalledWith({
      where: { key: INGESTION_CACHE_KEY },
      create: { key: INGESTION_CACHE_KEY, value: state },
      update: { value: state },
    });
  });

  it('swallows persistence failures so ingestion can continue', async () => {
    const { upsert } = await mocks();
    upsert.mockRejectedValueOnce(new Error('database down'));
    const { saveIngestionCache } = await import('../services/ingestion/cache.js');
    const logger = (await import('../logger.js')).default as unknown as { warn: Mock };

    await expect(saveIngestionCache({ validators: {}, sitemaps: {} })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      'Failed to persist ingestion cache state',
    );
  });

  it('prunes validators and sitemap cursors for removed sources/pages', async () => {
    const { activeValidatorUrls, createIngestionCacheState, pruneIngestionCache } =
      await import('../services/ingestion/cache.js');
    const { SIERRA_LEONE_SOURCES } = await import('../config/sources.js');
    const { SIERRA_LEONE_SITEMAP_SOURCES, SITEMAP_MAX_PAGES } = await import('../config/sitemap-sources.js');
    const feedUrl = SIERRA_LEONE_SOURCES[0].feedUrl;
    const activeSitemap = SIERRA_LEONE_SITEMAP_SOURCES[0];
    const activePage = `${activeSitemap.baseUrl}1.xml`;
    const extraPage = `${activeSitemap.baseUrl}${SITEMAP_MAX_PAGES + 1}.xml`;
    const cache = createIngestionCacheState();
    cache.validators[feedUrl] = { etag: '"feed"', lastModified: null };
    cache.validators[activePage] = { etag: '"page1"', lastModified: null };
    cache.validators['https://removed.example/feed'] = { etag: '"old"', lastModified: null };
    cache.validators[extraPage] = { etag: '"beyond"', lastModified: null };
    cache.sitemaps[activeSitemap.name] = { newest_lastmod: null, archive_page: 2, archive_complete: false };
    cache.sitemaps['Removed Sitemap'] = { newest_lastmod: null, archive_page: 1, archive_complete: false };

    expect(activeValidatorUrls().has(feedUrl)).toBe(true);
    expect(activeValidatorUrls().has(activePage)).toBe(true);
    expect(activeValidatorUrls().has(extraPage)).toBe(false);

    expect(pruneIngestionCache(cache)).toBe(3);
    expect(Object.keys(cache.validators).sort()).toEqual([activePage, feedUrl].sort());
    expect(Object.keys(cache.sitemaps)).toEqual([activeSitemap.name]);
  });

  it('builds conditional headers and remembers or clears validators', async () => {
    const { conditionalHeaders, createIngestionCacheState, rememberValidator } =
      await import('../services/ingestion/cache.js');

    expect(conditionalHeaders(undefined)).toEqual({});
    expect(conditionalHeaders({ etag: '"v1"', lastModified: null })).toEqual({ 'If-None-Match': '"v1"' });
    expect(conditionalHeaders({ etag: null, lastModified: 'yesterday' })).toEqual({
      'If-Modified-Since': 'yesterday',
    });

    const cache = createIngestionCacheState();
    rememberValidator(cache, 'https://feed.test/rss', {
      get: (name: string) => (name.toLowerCase() === 'etag' ? '"from-headers"' : undefined),
      'last-modified': 'Mon, 01 Jan 2026 00:00:00 GMT',
    });
    expect(cache.validators['https://feed.test/rss']).toEqual({
      etag: '"from-headers"',
      lastModified: 'Mon, 01 Jan 2026 00:00:00 GMT',
    });

    rememberValidator(cache, 'https://feed.test/rss', {});
    expect(cache.validators['https://feed.test/rss']).toBeUndefined();
  });
});
