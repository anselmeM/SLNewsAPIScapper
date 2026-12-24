import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import logger from '../logger.js';
import { __resetSourceHealth } from '../services/source-health.js';

vi.mock('../db.js', () => ({
  prisma: {
    article: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({ id: 1 }),
      upsert: vi.fn().mockResolvedValue({ id: 1 }),
    },
    video: {
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({ id: 1 }),
      update: vi.fn().mockResolvedValue({ id: 1 }),
    },
    apiKeyUsage: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    runtimeState: {
      upsert: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  },
}));

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const FEED_URLS = [
  'https://www.thesierraleonetelegraph.com/feed/',
  'https://politicosl.com/rss.xml',
  'https://sierraleoneconcordtimes.com/feed/',
  'https://sierraloaded.sl/feed',
  'https://thecalabashnewspaper.com/feed',
  'https://ayvnews.com/feed',
  'https://cocorioko.net/feed',
  'https://footballsierraleone.com/feed/',
  'https://moped.gov.sl/feed/',
];
const TELEGRAPH_SITEMAP_PAGE = (page: number) =>
  `https://www.thesierraleonetelegraph.com/wp-sitemap-posts-post-${page}.xml`;
const ARTICLE_PREFIX = 'https://example.com/article-';
const REPAIR_PREFIX = 'https://example.com/repair-';
const SITEMAP_STORY = 'https://example.com/sitemap-story';
const YOUTUBE_FEED_PREFIX = 'https://www.youtube.com/feeds/videos.xml?channel_id=';

const DEFAULT_FEED_DATE = 'Fri, 09 Oct 2026 12:00:00 GMT';

const EMPTY_ATOM_FEED =
  '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Empty</title></feed>';

type Mock = ReturnType<typeof vi.fn>;

/** The batched dedupe select (metadata + content provenance for repair). */
const EXISTING_ARTICLE_SELECT = {
  id: true,
  link: true,
  title: true,
  imageUrl: true,
  description: true,
  category: true,
  topics: true,
  teams: true,
  createdAt: true,
  archivedAt: true,
  source: true,
  paragraphs: true,
  contentSource: true,
  contentAttempts: true,
};

/** The bounded repair sweep query. */
const REPAIR_SWEEP_QUERY = {
  where: { contentSource: { in: ['empty', 'summary'] }, contentAttempts: { lt: 3 }, archivedAt: null },
  orderBy: { createdAt: 'asc' },
  take: 5,
  select: { id: true, link: true, source: true },
};

interface TestFeedItem {
  link: string;
  title: string;
  /** '' omits the <pubDate> element entirely. */
  pubDate?: string;
  /** RSS description; the parser exposes it as content + contentSnippet. */
  content?: string;
  categories?: string[];
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function rssXml(items: TestFeedItem[]): string {
  const itemsXml = items
    .map((item) => {
      const pubDate = item.pubDate === undefined ? DEFAULT_FEED_DATE : item.pubDate;
      return `
    <item>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(item.link)}</link>
      ${pubDate ? `<pubDate>${escapeXml(pubDate)}</pubDate>` : ''}
      ${item.content ? `<description><![CDATA[${item.content}]]></description>` : ''}
      ${(item.categories ?? []).map((category) => `<category>${escapeXml(category)}</category>`).join('')}
    </item>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Test Feed</title>${itemsXml}</channel></rss>`;
}

function sitemapXml(urls: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
    .map((url) => `<url><loc>${url}</loc></url>`)
    .join('')}</urlset>`;
}

function httpError(status: number): Error {
  const error = new Error(`HTTP ${status}`) as Error & { response: { status: number } };
  error.response = { status };
  return error;
}

/** Default routes: configured feeds (XML), sitemap 404 (end), empty YouTube feeds. */
function baseRoutes(feeds: Partial<Record<string, TestFeedItem[]>> = {}) {
  return (url: string): string | Error | undefined => {
    if (FEED_URLS.includes(url)) return rssXml(feeds[url] ?? []);
    if (url.startsWith('https://www.thesierraleonetelegraph.com/wp-sitemap-posts-post-')) return httpError(404);
    if (url.startsWith(YOUTUBE_FEED_PREFIX)) return EMPTY_ATOM_FEED;
    return undefined;
  };
}

type MockHttpResult = string | Error | { data?: string; status?: number; headers?: Record<string, string> };

function mockHttp(handler: (url: string) => MockHttpResult | undefined) {
  const axiosGet = axios.get as Mock;
  axiosGet.mockImplementation(async (url: string) => {
    const result = handler(String(url));
    if (result === undefined) throw new Error(`Unexpected HTTP request: ${url}`);
    if (result instanceof Error) throw result;
    if (typeof result === 'string') return { data: result, status: 200, headers: {} };
    return { data: result.data ?? '', status: result.status ?? 200, headers: result.headers ?? {} };
  });
}

function httpCalls(): string[] {
  return (axios.get as Mock).mock.calls.map(([url]) => String(url));
}

function articlePageCalls(): string[] {
  return httpCalls().filter((url) => url.startsWith(ARTICLE_PREFIX));
}

function existingRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 1,
    link: `${ARTICLE_PREFIX}1`,
    title: 'Existing Article',
    imageUrl: 'https://example.com/existing.jpg',
    description: 'Existing description',
    category: ['News'],
    topics: ['news'],
    teams: [],
    createdAt: new Date('2020-01-01T00:00:00.000Z'),
    archivedAt: null,
    source: 'The Sierra Leone Telegraph',
    paragraphs: ['Existing body paragraph.'],
    contentSource: 'page',
    contentAttempts: 0,
    ...overrides,
  };
}

/** findMany implementation: recent stories, source batch, sitemap links, or repair sweep. */
function findManyRouting(options: {
  rows?: (links: string[]) => Record<string, unknown>[];
  knownLinks?: string[];
  recentStories?: Array<{ link: string; title: string }>;
  repairCandidates?: Array<{ id: number; link: string; source: string }>;
}) {
  return (args: {
    where?: { link?: { in?: string[] }; source?: string; contentSource?: unknown; createdAt?: unknown };
  }): Promise<unknown[]> => {
    if (args.where?.createdAt) return Promise.resolve(options.recentStories ?? []);
    if (args.where?.contentSource) return Promise.resolve(options.repairCandidates ?? []);
    if (args.where?.source) return Promise.resolve((options.knownLinks ?? []).map((link) => ({ link })));
    const links = args.where?.link?.in ?? [];
    return Promise.resolve(options.rows ? options.rows(links) : []);
  };
}

async function articleMocks() {
  const { prisma } = await import('../db.js');
  return {
    findMany: prisma.article.findMany as Mock,
    findUnique: prisma.article.findUnique as Mock,
    update: prisma.article.update as Mock,
    upsert: prisma.article.upsert as Mock,
    videoFindMany: prisma.video.findMany as Mock,
    videoUpsert: prisma.video.upsert as Mock,
  };
}

/** The ingestion cache document the run persisted to runtime_state. */
async function savedIngestionCache(): Promise<{
  validators: Record<string, { etag: string | null; lastModified: string | null }>;
  sitemaps: Record<string, { archive_page: number; archive_complete: boolean }>;
}> {
  const { prisma } = await import('../db.js');
  const runtimeUpsert = prisma.runtimeState.upsert as Mock;
  const cacheCall = runtimeUpsert.mock.calls.find(
    ([args]) => (args as { where?: { key?: string } }).where?.key === 'ingestion_cache',
  );
  expect(cacheCall).toBeDefined();
  return (cacheCall as [{ create: { value: never } }])[0].create.value;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  __resetSourceHealth();
  (axios.get as Mock).mockReset();
  (axios.post as Mock).mockReset().mockResolvedValue({ status: 204 });

  const mocks = await articleMocks();
  mocks.findMany.mockReset().mockResolvedValue([]);
  mocks.findUnique.mockReset().mockResolvedValue(null);
  mocks.update.mockReset().mockResolvedValue({ id: 1 });
  mocks.upsert.mockReset().mockResolvedValue({ id: 1 });
  mocks.videoFindMany.mockReset().mockResolvedValue([]);
  mocks.videoUpsert.mockReset().mockResolvedValue({ id: 1 });
  const { prisma } = await import('../db.js');
  (prisma.runtimeState.findUnique as Mock).mockReset().mockResolvedValue(null);
  (prisma.runtimeState.upsert as Mock).mockReset().mockResolvedValue({});
  (prisma.$queryRawUnsafe as unknown as Mock)
    .mockReset()
    .mockImplementation(async (sql: string) =>
      typeof sql === 'string' && sql.includes('INSERT INTO "runtime_state"') ? [{ key: 'ingestion_lease' }] : [],
    );
});

describe('runSierraLeoneIngestion', () => {
  it('fills missing metadata on an existing article from one batched findMany', async () => {
    const link = `${ARTICLE_PREFIX}1`;
    mockHttp(
      baseRoutes({
        [FEED_URLS[0]]: [
          {
            link,
            title: 'Existing Article',
            content: '<p>Feed body paragraph.</p><img src="https://example.com/thumb.jpg">',
            categories: ['Politics'],
          },
        ],
      }),
    );

    const { findMany, findUnique, update, upsert } = await articleMocks();
    const row = existingRow({ id: 7, link, imageUrl: null, description: null, category: [] });
    findMany.mockImplementation(findManyRouting({ rows: (links) => (links.includes(link) ? [row] : []) }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    // Batched dedupe: one findMany for the source, no per-item findUnique.
    expect(findMany).toHaveBeenCalledWith({ where: { link: { in: [link] } }, select: EXISTING_ARTICLE_SELECT });
    expect(findUnique).not.toHaveBeenCalled();

    // One update per existing article, only with the fields that were missing.
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: {
        imageUrl: 'https://example.com/thumb.jpg',
        description: 'Feed body paragraph.',
        category: ['Politics'],
        topics: ['politics'],
      },
    });
    expect(upsert).not.toHaveBeenCalled();
    // Feed HTML already had the image, so no article page fetch was needed.
    expect(articlePageCalls()).toHaveLength(0);
    // Feeds go through the retry path (axios) instead of rss-parser.parseURL.
    expect(httpCalls()).toContain(FEED_URLS[0]);
  });

  it('does not overwrite existing complete metadata', async () => {
    const link = `${ARTICLE_PREFIX}2`;
    mockHttp(
      baseRoutes({
        [FEED_URLS[0]]: [
          {
            link,
            title: 'Complete Article',
            content: '<p>Body</p><img src="https://example.com/feed-image.jpg">',
            categories: ['Politics'],
          },
        ],
      }),
    );

    const { findMany, update, upsert } = await articleMocks();
    const row = existingRow({
      id: 11,
      link,
      imageUrl: 'https://example.com/existing.jpg',
      description: 'Existing description',
      category: ['Old Category'],
      topics: ['other'],
    });
    findMany.mockImplementation(findManyRouting({ rows: (links) => (links.includes(link) ? [row] : []) }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(articlePageCalls()).toHaveLength(0);
  });

  it('does not mutate or resurrect a soft-archived existing article', async () => {
    const link = `${ARTICLE_PREFIX}archived`;
    mockHttp((url) => {
      if (url === link)
        return '<html><body><div class="entry-content"><p>New page body paragraph.</p></div></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [
          {
            link,
            title: 'Changed Headline About Leone Stars',
            content: '<p>Changed feed body paragraph long enough to refresh.</p>',
          },
        ],
      })(url);
    });

    const { findMany, update, upsert } = await articleMocks();
    const row = existingRow({
      id: 80,
      link,
      title: 'Old title',
      description: null,
      imageUrl: null,
      category: ['News'],
      paragraphs: [],
      contentSource: 'empty',
      createdAt: new Date(),
      archivedAt: new Date(),
    });
    findMany.mockImplementation(findManyRouting({ rows: (links) => (links.includes(link) ? [row] : []) }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(articlePageCalls()).toHaveLength(0);
  });

  it('refreshes recent existing rows when headline, summary or feed body changes', async () => {
    const link = `${ARTICLE_PREFIX}refresh`;
    const feedParagraph = 'Expanded feed body paragraph that differs from the stored body.';
    mockHttp((url) => {
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [
          {
            link,
            title: 'Leone Stars Corrected Headline',
            content: `<p>${feedParagraph}</p>`,
            categories: ['Politics'],
          },
        ],
      })(url);
    });

    const { findMany, update, upsert } = await articleMocks();
    const row = existingRow({
      id: 70,
      link,
      title: 'Original Headline',
      description: 'Old summary',
      category: ['Politics'],
      topics: ['politics'],
      paragraphs: [],
      contentSource: 'feed',
      createdAt: new Date(),
    });
    findMany.mockImplementation(findManyRouting({ rows: (links) => (links.includes(link) ? [row] : []) }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 70 },
      data: expect.objectContaining({
        title: 'Leone Stars Corrected Headline',
        description: feedParagraph,
        paragraphs: [feedParagraph],
        contentSource: 'feed',
        contentAttempts: 0,
        teams: ['team:leone-stars'],
        lastContentAttemptAt: expect.any(Date),
      }),
    });
  });

  it('stores derived subject tags on newly ingested articles', async () => {
    const link = `${ARTICLE_PREFIX}leone-stars`;
    mockHttp((url) => {
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [
          {
            link,
            title: 'Leone Stars Win Opening AFCON Qualifier',
            content: '<p>Match report paragraph long enough to be stored as content.</p>',
            categories: ['Sports'],
          },
        ],
      })(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.teams).toEqual(['league:afcon', 'team:leone-stars']);
    expect(create.topics).toEqual(['sports']);
  });

  it('caps article-page image fetches at 10 across all feeds in one run', async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      link: `${ARTICLE_PREFIX}${i}`,
      title: `Article ${i}`,
      content: '<p>Feed content without any images.</p>',
      categories: ['News'],
    }));
    const feeds = Object.fromEntries(
      FEED_URLS.map((url, feedIndex) => [
        url,
        items.map((item, itemIndex) => {
          const words = [
            'alpha',
            'bravo',
            'charlie',
            'delta',
            'echo',
            'foxtrot',
            'golf',
            'hotel',
            'india',
            'juliet',
            'kilo',
            'lima',
            'mike',
            'november',
            'oscar',
            'papa',
            'quebec',
            'romeo',
            'sierra',
            'tango',
            'uniform',
            'victor',
            'whiskey',
            'xray',
            'yankee',
            'zulu',
            'amber',
            'bronze',
            'copper',
            'denim',
            'emerald',
            'flint',
            'garnet',
            'hazel',
            'ivory',
            'jade',
          ];
          return {
            ...item,
            link: `${ARTICLE_PREFIX}${feedIndex}-${itemIndex}`,
            title: `${words[feedIndex * 12 + itemIndex]} bulletin`,
          };
        }),
      ]),
    );

    mockHttp((url) => {
      if (url.startsWith(ARTICLE_PREFIX)) return '<html><head></head><body></body></html>';
      return baseRoutes(feeds)(url);
    });

    const { findMany, findUnique, update } = await articleMocks();
    findMany.mockImplementation(
      findManyRouting({
        rows: (links) =>
          links.map((link, index) =>
            existingRow({
              id: index + 1,
              link,
              imageUrl: null,
              description: 'Existing description',
              category: ['News'],
              source: 'News',
            }),
          ),
      }),
    );

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    // 108 candidates in one run (12 items x 9 feeds), but only 10 page fetches.
    expect(articlePageCalls()).toHaveLength(10);
    // One batch per source; no per-item findUnique.
    const batchCalls = findMany.mock.calls.filter(([args]) => {
      const where = (args as { where?: { link?: { in?: string[] } } }).where;
      return where?.link?.in !== undefined;
    });
    expect(batchCalls.length).toBeGreaterThan(0);
    expect(batchCalls.length).toBeLessThanOrEqual(FEED_URLS.length);
    for (const [args] of batchCalls) {
      expect((args as { where: { link: { in: string[] } } }).where.link.in).toHaveLength(12);
    }
    expect(findUnique).not.toHaveBeenCalled();
    // No image was found and description/category were complete: no writes.
    expect(update).not.toHaveBeenCalled();
  });

  it('fetches each new article page exactly once, prefers the feed image and records provenance', async () => {
    const linkA = `${ARTICLE_PREFIX}10`;
    const linkB = `${ARTICLE_PREFIX}11`;
    const feedParagraphB = 'B'.repeat(60);

    mockHttp((url) => {
      if (url === linkA) {
        return `<html><head><meta property="og:image" content="https://example.com/page-image.jpg"></head>
          <body><div class="entry-content"><p>Page paragraph A.</p></div></body></html>`;
      }
      if (url === linkB) return '<html><head></head><body></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [
          {
            link: linkA,
            title: 'New Article A',
            content: '<p>Feed paragraph A.</p><img src="https://example.com/feed-image.jpg">',
            categories: ['Politics'],
          },
          {
            link: linkB,
            title: 'New Article B',
            content: `<p>${feedParagraphB}</p>`,
            categories: ['News'],
          },
        ],
      })(url);
    });

    const { upsert } = await articleMocks();

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).toHaveBeenCalledTimes(2);
    const creates = upsert.mock.calls.map(([args]) => (args as { create: Record<string, unknown> }).create);
    const createA = creates.find((create) => create.link === linkA);
    const createB = creates.find((create) => create.link === linkB);

    // Feed image wins over the page og:image; page paragraph wins over feed HTML.
    expect(createA?.imageUrl).toBe('https://example.com/feed-image.jpg');
    expect(createA?.topics).toEqual(['politics']);
    expect(createA?.paragraphs).toEqual(['Page paragraph A.']);
    expect(createA?.contentSource).toBe('page');
    expect(createA?.contentAttempts).toBe(0);
    expect(createA?.lastContentAttemptAt).toBeNull();
    // No feed image -> page og:image; no selector paragraphs -> feed HTML fallback.
    expect(createB?.imageUrl).toBeNull();
    expect(createB?.topics).toEqual(['news']);
    expect(createB?.paragraphs).toEqual([feedParagraphB]);
    expect(createB?.contentSource).toBe('feed');
    expect(createB?.contentAttempts).toBe(0);
    // Date provenance is persisted with the raw publisher value.
    expect(createA?.pubDateSource).toBe('published');
    expect(createA?.pubDateRaw).toBe(DEFAULT_FEED_DATE);

    // Exactly one page fetch per new article, no duplicate content+image requests.
    expect(articlePageCalls().filter((url) => url === linkA)).toHaveLength(1);
    expect(articlePageCalls().filter((url) => url === linkB)).toHaveLength(1);
  });

  it('stores an undated feed item with missing provenance instead of throwing', async () => {
    const link = `${ARTICLE_PREFIX}20`;
    mockHttp((url) => {
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [{ link, title: 'Undated Article', pubDate: '', content: '<p>Feed body paragraph.</p>' }],
      })(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await expect(runSierraLeoneIngestion({ skipImageBackfill: true })).resolves.toMatchObject({ status: 'ok' });

    expect(upsert).toHaveBeenCalledTimes(1);
    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.pubDateSource).toBe('missing');
    expect(create.pubDateRaw).toBeNull();
    expect((create.pubDate as Date).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('keeps the raw unparseable date and marks provenance missing', async () => {
    const link = `${ARTICLE_PREFIX}21`;
    mockHttp((url) => {
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [{ link, title: 'Bad Date Article', pubDate: 'not-a-date', content: '<p>Feed body.</p>' }],
      })(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.pubDateSource).toBe('missing');
    expect(create.pubDateRaw).toBe('not-a-date');
  });

  it('clamps a wildly future date to now and keeps the raw value', async () => {
    const link = `${ARTICLE_PREFIX}22`;
    const future = 'Tue, 01 Jan 2098 00:00:00 GMT';
    mockHttp((url) => {
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({
        [FEED_URLS[0]]: [{ link, title: 'Future Dated', pubDate: future, content: '<p>Feed body.</p>' }],
      })(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.pubDateSource).toBe('clamped');
    expect(create.pubDateRaw).toBe(future);
    expect((create.pubDate as Date).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((create.pubDate as Date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('repairs empty content inline from the feed pass', async () => {
    const link = `${ARTICLE_PREFIX}30`;
    mockHttp((url) => {
      if (url === link) {
        return '<html><body><div class="entry-content"><p>Repaired paragraph after fetch.</p></div></body></html>';
      }
      return baseRoutes({ [FEED_URLS[0]]: [{ link, title: 'Empty Content Article' }] })(url);
    });

    const { findMany, update, upsert } = await articleMocks();
    const row = existingRow({
      id: 30,
      link,
      paragraphs: [],
      contentSource: 'empty',
      contentAttempts: 1,
    });
    findMany.mockImplementation(findManyRouting({ rows: (links) => (links.includes(link) ? [row] : []) }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    // The feed "summary" body is not used; the page body is stored and attempts reset.
    expect(upsert).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 30 },
        data: expect.objectContaining({
          paragraphs: ['Repaired paragraph after fetch.'],
          contentSource: 'page',
          contentAttempts: 0,
          lastContentAttemptAt: expect.any(Date),
        }),
      }),
    );
    expect(articlePageCalls().filter((url) => url === link)).toHaveLength(1);
  });

  it('caps the repair sweep at 5 and increments attempts when the page has no body', async () => {
    const candidates = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      link: `${REPAIR_PREFIX}${i}`,
      source: 'Politico SL',
    }));
    mockHttp((url) => {
      if (url.startsWith(REPAIR_PREFIX)) return '<html><body><p>No matching selector here.</p></body></html>';
      return baseRoutes({})(url);
    });

    const { findMany, update } = await articleMocks();
    findMany.mockImplementation(findManyRouting({ repairCandidates: candidates }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(findMany).toHaveBeenCalledWith(REPAIR_SWEEP_QUERY);
    expect(httpCalls().filter((url) => url.startsWith(REPAIR_PREFIX))).toHaveLength(5);
    expect(update).toHaveBeenCalledTimes(5);
    for (const [args] of update.mock.calls) {
      expect(args).toEqual(
        expect.objectContaining({
          data: {
            contentSource: 'empty',
            contentAttempts: { increment: 1 },
            lastContentAttemptAt: expect.any(Date),
          },
        }),
      );
    }
    // The sixth candidate waits for a later run (shared per-run repair cap).
    expect(httpCalls()).not.toContain(`${REPAIR_PREFIX}5`);
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      expect.objectContaining({ repaired: 5 }),
      'Content repair budget exhausted; remaining rows wait for a later run',
    );
  });

  it('marks a successful sweep repair as page content with attempts reset', async () => {
    const candidate = { id: 77, link: `${REPAIR_PREFIX}success`, source: 'The Sierra Leone Telegraph' };
    mockHttp((url) => {
      if (url === candidate.link) {
        return '<html><body><div class="entry-content"><p>Sweep repaired body paragraph.</p></div></body></html>';
      }
      return baseRoutes({})(url);
    });

    const { findMany, update } = await articleMocks();
    findMany.mockImplementation(findManyRouting({ repairCandidates: [candidate] }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(update).toHaveBeenCalledWith({
      where: { id: 77 },
      data: {
        paragraphs: ['Sweep repaired body paragraph.'],
        contentSource: 'page',
        contentAttempts: 0,
        lastContentAttemptAt: expect.any(Date),
      },
    });
  });

  it('stores an empty sitemap body instead of fabricating one, with date provenance', async () => {
    const pageHtml = `<html><head>
      <meta property="og:title" content="Sitemap Story">
      <meta property="og:description" content="Meta description from og.">
      <meta property="article:published_time" content="2026-09-01T10:00:00Z">
      </head><body><p>Too short to be a paragraph.</p></body></html>`;

    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return sitemapXml([SITEMAP_STORY]);
      if (url === SITEMAP_STORY) return pageHtml;
      return baseRoutes({})(url);
    });

    const { findMany, upsert } = await articleMocks();
    findMany.mockImplementation(findManyRouting({}));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).toHaveBeenCalledTimes(1);
    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    // No fabricated body from the description/title.
    expect(create.paragraphs).toEqual([]);
    expect(create.contentSource).toBe('empty');
    expect(create.contentAttempts).toBe(1);
    expect(create.lastContentAttemptAt).toBeInstanceOf(Date);
    // Description still comes from og/meta.
    expect(create.description).toBe('Meta description from og.');
    // Page date parsed with provenance.
    expect(create.pubDateSource).toBe('published');
    expect(create.pubDateRaw).toBe('2026-09-01T10:00:00Z');
    expect(create.pubDate).toEqual(new Date('2026-09-01T10:00:00Z'));
  });

  it('remembers a sitemap validator only after the page was fully ingested', async () => {
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return { data: sitemapXml([SITEMAP_STORY]), headers: { etag: '"sm-ok"' } };
      if (url === SITEMAP_STORY)
        return '<html><head><meta property="og:title" content="Sitemap Story"></head><body><div class="entry-content"><p>A sitemap story paragraph that is comfortably longer than forty characters.</p></div></body></html>';
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    const saved = await savedIngestionCache();
    expect(saved.validators[TELEGRAPH_SITEMAP_PAGE(1)]).toEqual({ etag: '"sm-ok"', lastModified: null });
  });

  it('does not remember a sitemap validator when an item failed', async () => {
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1))
        return { data: sitemapXml([SITEMAP_STORY]), headers: { etag: '"sm-bad"' } };
      if (url === SITEMAP_STORY) return httpError(500);
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    // A stored validator would turn the next run into a 304 and the failed
    // story would never be retried.
    const saved = await savedIngestionCache();
    expect(saved.validators[TELEGRAPH_SITEMAP_PAGE(1)]).toBeUndefined();
  });

  it('stores null for a sitemap og:image that fails the safety probe', async () => {
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return sitemapXml([SITEMAP_STORY]);
      if (url === SITEMAP_STORY)
        return '<html><head><meta property="og:title" content="Sitemap Story"><meta property="og:image" content="http://169.254.169.254/latest/meta-data.jpg"></head><body><div class="entry-content"><p>A sitemap story paragraph that is comfortably longer than forty characters.</p></div></body></html>';
      return baseRoutes({})(url);
    });
    const { upsert } = await articleMocks();

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ imageUrl: null }),
      }),
    );
  });

  it('stops the recent sitemap walk after two known pages and resumes archive at the next page', async () => {
    const known = ['a', 'b', 'c', 'd'].map((slug) => `${ARTICLE_PREFIX}${slug}`);
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return sitemapXml([known[0], known[1]]);
      if (url === TELEGRAPH_SITEMAP_PAGE(2)) return sitemapXml([known[2], known[3]]);
      if (url === TELEGRAPH_SITEMAP_PAGE(3)) return sitemapXml([`${ARTICLE_PREFIX}unknown`]);
      return baseRoutes({})(url);
    });

    const { findMany, upsert } = await articleMocks();
    findMany.mockImplementation(findManyRouting({ knownLinks: known }));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    // Pages 1 and 2 are fully known so the recent walk converges; the archive
    // cursor then inspects the next untouched page (3) once.
    expect(httpCalls().filter((url) => url === TELEGRAPH_SITEMAP_PAGE(1))).toHaveLength(1);
    expect(httpCalls().filter((url) => url === TELEGRAPH_SITEMAP_PAGE(2))).toHaveLength(1);
    expect(httpCalls().filter((url) => url === TELEGRAPH_SITEMAP_PAGE(3))).toHaveLength(1);
    // The unknown archive article fetch fails in this fixture, so nothing is created.
    expect(upsert).not.toHaveBeenCalled();
  });

  it('treats a 404 sitemap page as the normal end of the sitemap', async () => {
    mockHttp(baseRoutes({}));

    const { findMany, upsert } = await articleMocks();
    findMany.mockImplementation(findManyRouting({}));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(httpCalls().filter((url) => url === TELEGRAPH_SITEMAP_PAGE(1))).toHaveLength(1);
    expect(httpCalls()).not.toContain(TELEGRAPH_SITEMAP_PAGE(2));
    expect(upsert).not.toHaveBeenCalled();
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, status: 404 }),
      'Sitemap end reached (404/410)',
    );
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled();
  });

  it('logs an error and stops on non-404 sitemap failures', async () => {
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return httpError(500);
      return baseRoutes({})(url);
    });

    const { findMany } = await articleMocks();
    findMany.mockImplementation(findManyRouting({}));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(httpCalls().filter((url) => url === TELEGRAPH_SITEMAP_PAGE(1))).toHaveLength(3); // retried
    expect(httpCalls()).not.toContain(TELEGRAPH_SITEMAP_PAGE(2));
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1 }),
      'Sitemap page fetch failed; stopping sitemap walk',
    );
  });

  it('does no HTTP work when the run deadline has already passed', async () => {
    mockHttp(baseRoutes({}));

    const { findMany, findUnique, videoFindMany } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ deadlineAt: Date.now() - 1000, skipImageBackfill: true });

    expect(axios.get).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
    expect(videoFindMany).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      status: 'partial',
      deadline_reached: true,
      phases: {
        feeds: { status: 'skipped', attempted: 0 },
        repairs: { status: 'skipped' },
        images: { status: 'skipped' },
        sitemap: { status: 'skipped' },
        videos: { status: 'skipped' },
      },
    });
  });

  it('retries a failing feed through the HTTP path before parsing it', async () => {
    const link = `${ARTICLE_PREFIX}12`;
    let feedAttempts = 0;

    mockHttp((url) => {
      if (url === FEED_URLS[0]) {
        feedAttempts++;
        return feedAttempts === 1 ? httpError(500) : rssXml([{ link, title: 'Retried Article' }]);
      }
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({})(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(feedAttempts).toBe(2);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('reports a partial run when every feed fails but video channels still succeed', async () => {
    mockHttp((url) => (FEED_URLS.includes(url) ? new Error('network error') : baseRoutes({})(url)));

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });
    expect(summary.status).toBe('partial');
    expect(summary.phases.feeds).toMatchObject({ status: 'partial', attempted: 9, succeeded: 0, failed: 9 });
    expect(summary.phases.videos).toMatchObject({ channels_attempted: 8, channels_succeeded: 8, channels_failed: 0 });
    expect(upsert).not.toHaveBeenCalled();

    // The failed feed's health snapshot is still persisted for the next run.
    const { prisma } = await import('../db.js');
    const runtimeUpsert = prisma.runtimeState.upsert as Mock;
    expect(runtimeUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'source_health' },
        create: expect.objectContaining({ key: 'source_health' }),
      }),
    );
    const persisted = runtimeUpsert.mock.calls[0][0] as {
      create: { value: { sources: Array<{ source: string; failures: number }> } };
    };
    expect(persisted.create.value.sources).toContainEqual(
      expect.objectContaining({ source: 'The Sierra Leone Telegraph', kind: 'news', failures: 1 }),
    );
  });

  it('marks the run failed and persists it when no configured source succeeds', async () => {
    mockHttp((url) => {
      if (FEED_URLS.includes(url) || url.startsWith(YOUTUBE_FEED_PREFIX)) return httpError(503);
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(summary.status).toBe('failed');
    expect(summary.phases.feeds).toMatchObject({ status: 'partial', attempted: 9, failed: 9 });
    expect(summary.phases.videos).toMatchObject({
      channels_attempted: 8,
      channels_succeeded: 0,
      channels_failed: 8,
    });

    const { prisma } = await import('../db.js');
    const runtimeUpsert = prisma.runtimeState.upsert as Mock;
    const runCall = runtimeUpsert.mock.calls.find(
      ([args]) => (args as { where?: { key?: string } }).where?.key === 'ingestion_last_run',
    );
    expect(runCall?.[0]).toEqual(
      expect.objectContaining({
        where: { key: 'ingestion_last_run' },
        create: expect.objectContaining({
          key: 'ingestion_last_run',
          value: expect.objectContaining({ status: 'failed' }),
        }),
      }),
    );
  });

  it('notifies the alert webhook when a phase fails fatally', async () => {
    mockHttp(baseRoutes({}));
    const { prisma } = await import('../db.js');
    (prisma.article.findMany as Mock).mockRejectedValueOnce(new Error('database exploded'));
    process.env.ALERT_WEBHOOK_URL = 'https://hooks.example.test/ingest';
    try {
      const { runSierraLeoneIngestion } = await import('../services/scraper.js');
      await expect(runSierraLeoneIngestion({ skipImageBackfill: true })).rejects.toThrow('database exploded');

      // The summary is persisted first and the webhook hears about it before
      // the error leaves the process.
      expect(axios.post as Mock).toHaveBeenCalledWith(
        'https://hooks.example.test/ingest',
        expect.objectContaining({ text: expect.stringContaining('SLNews ingestion failed') }),
        { timeout: 5000 },
      );
    } finally {
      delete process.env.ALERT_WEBHOOK_URL;
    }
  });

  it('skips the run when another process holds the ingestion lease', async () => {
    mockHttp(baseRoutes({}));
    const { prisma } = await import('../db.js');
    const queryRawUnsafe = prisma.$queryRawUnsafe as unknown as Mock;
    queryRawUnsafe.mockResolvedValueOnce([]);
    const { findMany } = await articleMocks();
    findMany.mockClear();

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(summary).toMatchObject({
      status: 'skipped',
      deadline_reached: false,
      phases: { feeds: { status: 'skipped', attempted: 0 }, videos: { status: 'skipped' } },
    });
    expect(axios.get).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
    // A skipped run must not overwrite the last real run summary or source health.
    expect(prisma.runtimeState.upsert).not.toHaveBeenCalled();
    // Only the failed acquire attempt ran; no release for a lease we do not own.
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(String(queryRawUnsafe.mock.calls[0][0])).toContain('ON CONFLICT');
  });

  it('runs video ingestion before article feeds so archive work cannot starve it', async () => {
    mockHttp(baseRoutes({}));

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    const calls = httpCalls();
    const firstFeedIndex = calls.findIndex((url) => FEED_URLS.includes(url));
    const videoCalls = calls.filter((url) => url.startsWith(YOUTUBE_FEED_PREFIX));
    expect(videoCalls).toHaveLength(8);
    expect(firstFeedIndex).toBeGreaterThan(0);
    expect(calls.slice(0, videoCalls.length).every((url) => url.startsWith(YOUTUBE_FEED_PREFIX))).toBe(true);
    expect(summary.phases.videos.status).toBe('ok');
  });

  it('acquires and releases the ingestion lease around a run', async () => {
    mockHttp(baseRoutes({}));
    const { prisma } = await import('../db.js');
    const queryRawUnsafe = prisma.$queryRawUnsafe as unknown as Mock;

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(summary.status).toBe('ok');
    expect(queryRawUnsafe).toHaveBeenCalledTimes(2);
    expect(String(queryRawUnsafe.mock.calls[0][0])).toContain('INSERT INTO "runtime_state"');
    expect(queryRawUnsafe.mock.calls[0][1]).toBe('ingestion_lease');
    const lease = JSON.parse(String(queryRawUnsafe.mock.calls[0][2])) as {
      owner: string;
      acquired_at: string;
      expires_at: number;
    };
    expect(lease.owner).toMatch(/^[0-9a-f-]{36}$/);
    expect(lease.expires_at).toBeGreaterThan(Date.now() + 45 * 60 * 1000);
    expect(String(queryRawUnsafe.mock.calls[1][0])).toContain('DELETE FROM "runtime_state"');
    expect(queryRawUnsafe.mock.calls[1][1]).toBe('ingestion_lease');
    expect(queryRawUnsafe.mock.calls[1][2]).toBe(lease.owner);
  });

  it('returns a phase-by-phase summary and persists it with the run', async () => {
    const link = `${ARTICLE_PREFIX}99`;
    mockHttp((url) => {
      if (url === link) return '<html><head></head><body></body></html>';
      return baseRoutes({ [FEED_URLS[0]]: [{ link, title: 'Summary Article' }] })(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(summary.status).toBe('ok');
    expect(summary.deadline_reached).toBe(false);
    expect(summary.duration_ms).toBeGreaterThanOrEqual(0);
    expect(summary.phases.feeds).toMatchObject({
      status: 'ok',
      attempted: 9,
      succeeded: 9,
      failed: 0,
      skipped: 0,
      created: 1,
      updated: 0,
      failed_items: 0,
    });
    expect(summary.phases.repairs).toMatchObject({ status: 'skipped', attempted: 0, repaired: 0 });
    expect(summary.phases.images).toEqual({
      status: 'skipped',
      duration_ms: 0,
      filled: 0,
      revalidated: 0,
      missing_remaining: 0,
    });
    expect(summary.phases.sitemap.status).toBe('ok');
    expect(summary.phases.videos).toMatchObject({
      channels_attempted: 8,
      channels_succeeded: 8,
      channels_failed: 0,
      channels_skipped: 0,
    });

    const { prisma } = await import('../db.js');
    const runtimeUpsert = prisma.runtimeState.upsert as Mock;
    const runCall = runtimeUpsert.mock.calls.find(
      ([args]) => (args as { where?: { key?: string } }).where?.key === 'ingestion_last_run',
    );
    expect(runCall).toBeDefined();
    const persistedRun = (runCall as [{ create: { value: { status: string } } }])[0];
    expect(persistedRun.create.value.status).toBe('ok');
  });

  it('skips sitemap stories that duplicate a recent story from another source', async () => {
    const sitemapDup = `${ARTICLE_PREFIX}sitemap-dup`;
    const pageHtml = `<html><head><meta property="og:title" content="Leone Stars Win Big Match"></head>
      <body><div class="entry-content"><p>A body paragraph long enough to count.</p></div></body></html>`;
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return sitemapXml([sitemapDup]);
      if (url === sitemapDup) return pageHtml;
      return baseRoutes({})(url);
    });

    const { findMany, upsert } = await articleMocks();
    findMany.mockImplementation(
      findManyRouting({
        recentStories: [{ link: `${ARTICLE_PREFIX}other-source`, title: 'Leone Stars Win Big Match' }],
      }),
    );

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).not.toHaveBeenCalled();
    expect(summary.phases.sitemap.ingested).toBe(0);
  });

  it('sends conditional feed headers and skips parsing on 304', async () => {
    const { prisma } = await import('../db.js');
    const findUnique = prisma.runtimeState.findUnique as Mock;
    findUnique.mockImplementation((args: { where?: { key?: string } }) =>
      args.where?.key === 'ingestion_cache'
        ? Promise.resolve({
            value: {
              validators: {
                [FEED_URLS[0]]: { etag: '"feed-v1"', lastModified: 'Wed, 21 Oct 2026 07:28:00 GMT' },
              },
              sitemaps: {},
            },
          })
        : Promise.resolve(null),
    );
    mockHttp((url) => {
      if (url === FEED_URLS[0]) return { status: 304, data: '' };
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    const feedCall = (axios.get as Mock).mock.calls.find(([url]) => url === FEED_URLS[0]);
    expect(feedCall?.[1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          'If-None-Match': '"feed-v1"',
          'If-Modified-Since': 'Wed, 21 Oct 2026 07:28:00 GMT',
        }),
      }),
    );
    expect(summary.phases.feeds).toMatchObject({
      status: 'ok',
      attempted: 9,
      succeeded: 9,
      failed: 0,
      not_modified: 1,
      created: 0,
    });
  });

  it('remembers feed validators returned by a 200 response', async () => {
    mockHttp((url) => {
      if (url === FEED_URLS[0]) {
        return { data: rssXml([]), headers: { etag: '"feed-v2"', 'last-modified': 'Thu, 22 Oct 2026 00:00:00 GMT' } };
      }
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    const saved = await savedIngestionCache();
    expect(saved.validators[FEED_URLS[0]]).toEqual({
      etag: '"feed-v2"',
      lastModified: 'Thu, 22 Oct 2026 00:00:00 GMT',
    });
  });

  it('does not remember a validator for a feed that failed to parse', async () => {
    const { prisma } = await import('../db.js');
    (prisma.runtimeState.findUnique as Mock).mockImplementation((args: { where?: { key?: string } }) =>
      args.where?.key === 'ingestion_cache'
        ? Promise.resolve({
            value: { validators: { [FEED_URLS[0]]: { etag: '"old"', lastModified: null } }, sitemaps: {} },
          })
        : Promise.resolve(null),
    );
    mockHttp((url) => {
      if (url === FEED_URLS[0]) return { data: '<rss><channel><item>unclosed', headers: { etag: '"new"' } };
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    // A stored validator would make every later run a 304 "success".
    const saved = await savedIngestionCache();
    expect(saved.validators[FEED_URLS[0]]).toBeUndefined();
    expect(summary.phases.feeds.failed).toBeGreaterThan(0);
  });

  it('drops the feed validator when an item failed so it is retried', async () => {
    const link = `${ARTICLE_PREFIX}retry-me`;
    mockHttp(
      baseRoutes({
        [FEED_URLS[0]]: [{ link, title: 'Retry Me' }],
      }),
    );
    const { upsert } = await articleMocks();
    upsert.mockReset().mockRejectedValueOnce(new Error('database hiccup')).mockResolvedValue({ id: 1 });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    const summary = await runSierraLeoneIngestion({ skipImageBackfill: true });

    const saved = await savedIngestionCache();
    expect(saved.validators[FEED_URLS[0]]).toBeUndefined();
    expect(summary.phases.feeds.failed_items).toBeGreaterThan(0);
  });

  it('uses sitemap conditional headers and resumes the persisted archive cursor', async () => {
    const page4 = TELEGRAPH_SITEMAP_PAGE(4);
    const cache = {
      validators: { [TELEGRAPH_SITEMAP_PAGE(1)]: { etag: '"sm-v1"', lastModified: null } },
      sitemaps: {
        'The Sierra Leone Telegraph': { newest_lastmod: null, archive_page: 4, archive_complete: false },
      },
    };
    const { prisma } = await import('../db.js');
    (prisma.runtimeState.findUnique as Mock).mockImplementation((args: { where?: { key?: string } }) =>
      args.where?.key === 'ingestion_cache' ? Promise.resolve({ value: cache }) : Promise.resolve(null),
    );
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return { status: 304, data: '' };
      if (url === page4) return sitemapXml([]);
      if (url.startsWith('https://www.thesierraleonetelegraph.com/wp-sitemap-posts-post-')) return httpError(404);
      return baseRoutes({})(url);
    });

    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    const page1Call = (axios.get as Mock).mock.calls.find(([url]) => url === TELEGRAPH_SITEMAP_PAGE(1));
    expect(page1Call?.[1]).toEqual(
      expect.objectContaining({ headers: expect.objectContaining({ 'If-None-Match': '"sm-v1"' }) }),
    );
    expect(httpCalls()).toContain(page4);
    expect(httpCalls()).not.toContain(TELEGRAPH_SITEMAP_PAGE(2));
    expect(httpCalls()).not.toContain(TELEGRAPH_SITEMAP_PAGE(3));

    const runtimeUpsert = prisma.runtimeState.upsert as Mock;
    const cacheCall = runtimeUpsert.mock.calls.find(
      ([args]) => (args as { where?: { key?: string } }).where?.key === 'ingestion_cache',
    );
    expect(cacheCall).toBeDefined();
    const saved = (cacheCall as [{ create: { value: typeof cache } }])[0].create.value;
    expect(saved.validators[TELEGRAPH_SITEMAP_PAGE(1)]).toEqual({ etag: '"sm-v1"', lastModified: null });
    expect(saved.sitemaps['The Sierra Leone Telegraph']).toMatchObject({ archive_page: 4, archive_complete: true });
  });

  it('falls back to JSON-LD body content and the page meta description', async () => {
    const link = `${ARTICLE_PREFIX}jsonld`;
    const bodyA = 'First JSON-LD paragraph that is comfortably longer than forty characters.';
    const bodyB = 'Second JSON-LD paragraph that is also comfortably longer than forty characters.';
    const pageHtml = `<html><head>
      <meta property="og:description" content="Page meta summary">
      </head><body>
        <div class="entry-content"><div class="not-a-paragraph">Changed markup</div></div>
        <script type="application/ld+json">${JSON.stringify({ articleBody: `${bodyA}\n\n${bodyB}` })}</script>
      </body></html>`;
    mockHttp((url) => {
      if (url === link) return pageHtml;
      return baseRoutes({
        [FEED_URLS[0]]: [{ link, title: 'Fallback Extraction Article' }],
      })(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).toHaveBeenCalledTimes(1);
    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.paragraphs).toEqual([bodyA, bodyB]);
    expect(create.contentSource).toBe('page');
    expect(create.description).toBe('Page meta summary');
  });

  it('uses sitemap extraction fallback for old archive pages with changed markup', async () => {
    const story = SITEMAP_STORY;
    const body = 'Archive body paragraph that is comfortably longer than forty characters.';
    const pageHtml = `<html><head>
      <meta property="og:title" content="Archive Story">
      <meta property="og:description" content="Archive summary">
      <meta property="article:published_time" content="2026-09-01T10:00:00Z">
      </head><body>
        <main><p>${body}</p></main>
      </body></html>`;
    mockHttp((url) => {
      if (url === TELEGRAPH_SITEMAP_PAGE(1)) return sitemapXml([story]);
      if (url === story) return pageHtml;
      if (url.startsWith('https://www.thesierraleonetelegraph.com/wp-sitemap-posts-post-')) return httpError(404);
      return baseRoutes({})(url);
    });

    const { findMany, upsert } = await articleMocks();
    findMany.mockImplementation(findManyRouting({}));
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await runSierraLeoneIngestion({ skipImageBackfill: true });

    expect(upsert).toHaveBeenCalledTimes(1);
    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.paragraphs).toEqual([body]);
    expect(create.contentSource).toBe('page');
  });

  it('handles individual article ingestion errors without aborting the run', async () => {
    const link = `${ARTICLE_PREFIX}13`;
    const feedParagraph = 'C'.repeat(60);

    mockHttp((url) => {
      if (url === link) return new Error('network error');
      return baseRoutes({
        [FEED_URLS[0]]: [{ link, title: 'Bad Article', content: `<p>${feedParagraph}</p>` }],
      })(url);
    });

    const { upsert } = await articleMocks();
    const { runSierraLeoneIngestion } = await import('../services/scraper.js');
    await expect(runSierraLeoneIngestion({ skipImageBackfill: true })).resolves.not.toThrow();

    // Page fetch failed but the feed-HTML fallback still produces an article.
    expect(upsert).toHaveBeenCalledTimes(1);
    const create = (upsert.mock.calls[0][0] as { create: Record<string, unknown> }).create;
    expect(create.paragraphs).toEqual([feedParagraph]);
    expect(create.contentSource).toBe('feed');
  });
});

describe('parseSitemapUrls', () => {
  it('extracts loc URLs from sitemap XML', async () => {
    const { parseSitemapUrls } = await import('../services/scraper.js');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://example.com/a</loc></url>
        <url><loc>https://example.com/b</loc></url>
        <url><loc>   </loc></url>
      </urlset>`;
    expect(parseSitemapUrls(xml)).toEqual(['https://example.com/a', 'https://example.com/b']);
  });

  it('returns an empty array for XML without URLs', async () => {
    const { parseSitemapUrls } = await import('../services/scraper.js');
    expect(parseSitemapUrls('<urlset></urlset>')).toEqual([]);
  });

  it('parses sitemap entries with optional lastmod timestamps', async () => {
    const { parseSitemapEntries } = await import('../services/ingestion/sitemap.js');
    const entries = parseSitemapEntries(
      `<urlset>
        <url><loc>https://example.com/a</loc><lastmod>2026-09-01T10:00:00Z</lastmod></url>
        <url><loc>https://example.com/b</loc></url>
        <url><loc>https://example.com/c</loc><lastmod>not-a-date</lastmod></url>
      </urlset>`,
    );
    expect(entries).toEqual([
      { loc: 'https://example.com/a', lastmod: Date.parse('2026-09-01T10:00:00Z') },
      { loc: 'https://example.com/b', lastmod: null },
      { loc: 'https://example.com/c', lastmod: null },
    ]);
  });
});
