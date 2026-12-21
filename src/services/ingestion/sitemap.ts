import * as cheerio from 'cheerio';
import { prisma } from '../../db.js';
import { SIERRA_LEONE_SITEMAP_SOURCES, type SitemapSourceConfig } from '../../config/sitemap-sources.js';
import { parsePublishedDate } from '../../utils/dates.js';
import { USER_AGENT, fetchWithRetry } from '../../utils/http.js';
import { normalizeArticleUrl } from '../../utils/url.js';
import logger from '../../logger.js';
import type { DedupeIndex } from '../dedupe.js';
import { extractArticleParagraphs, summarizeParagraphs } from './content.js';
import { tagsForText } from '../team-tags.js';
import {
  conditionalHeaders,
  createIngestionCacheState,
  rememberValidator,
  type IngestionCacheState,
  type SitemapCursorState,
} from './cache.js';
import { parseSitemapEntries, type SitemapEntry } from './sitemap-parser.js';

export { parseSitemapEntries, parseSitemapUrls, type SitemapEntry } from './sitemap-parser.js';

const SITEMAP_MAX_PAGES = 20;
const SITEMAP_MAX_INGEST_PER_RUN = 50;
const SITEMAP_KNOWN_PAGES_BEFORE_STOP = 2;
const SITEMAP_ARCHIVE_PAGES_PER_RUN = 3;
const SITEMAP_END_STATUSES = new Set([404, 410]);

function httpStatusOf(err: unknown): number | undefined {
  return (err as { response?: { status?: number } }).response?.status;
}

function readBody(data: unknown): string {
  return typeof data === 'string' ? data : String(data);
}

function sitemapPageUrl(source: SitemapSourceConfig, page: number): string {
  return `${source.baseUrl}${page}.xml`;
}

function maxLastmodOf(entries: SitemapEntry[]): number | null {
  let max: number | null = null;
  for (const entry of entries) {
    if (entry.lastmod === null) continue;
    if (max === null || entry.lastmod > max) max = entry.lastmod;
  }
  return max;
}

async function loadExistingLinks(sourceName: string, deadlineAt: number): Promise<Set<string>> {
  const rows = await prisma.article.findMany({
    where: { source: sourceName },
    select: { link: true },
  });
  if (Date.now() >= deadlineAt) {
    logger.warn({ deadlineAt }, 'Ingestion deadline reached; skipping sitemap walk');
  }
  return new Set(rows.map((row) => row.link));
}

type SitemapPageRead =
  { status: 'ok'; entries: SitemapEntry[] } | { status: 'not-modified' } | { status: 'end' } | { status: 'error' };

/** Reads one sitemap page with conditional GET and persists validators. */
async function readSitemapPage(
  source: SitemapSourceConfig,
  page: number,
  deadlineAt: number,
  cache: IngestionCacheState,
): Promise<SitemapPageRead> {
  const sitemapUrl = sitemapPageUrl(source, page);
  try {
    const response = await fetchWithRetry(
      sitemapUrl,
      {
        timeout: 15000,
        headers: {
          'User-Agent': USER_AGENT,
          ...conditionalHeaders(cache.validators[sitemapUrl]),
        },
      },
      { deadlineMs: deadlineAt, acceptNotModified: true },
    );
    if (response.status === 304) {
      logger.info({ page, source: source.name }, 'Sitemap page not modified (304)');
      return { status: 'not-modified' };
    }
    rememberValidator(cache, sitemapUrl, response.headers);
    return { status: 'ok', entries: parseSitemapEntries(readBody(response.data)) };
  } catch (err) {
    const status = httpStatusOf(err);
    if (status !== undefined && SITEMAP_END_STATUSES.has(status)) {
      logger.info({ page, status }, 'Sitemap end reached (404/410)');
      return { status: 'end' };
    }
    logger.error({ page, err }, 'Sitemap page fetch failed; stopping sitemap walk');
    return { status: 'error' };
  }
}

async function ingestSitemapUrl(
  url: string,
  source: SitemapSourceConfig,
  deadlineAt: number,
  dedupeIndex?: DedupeIndex,
): Promise<boolean> {
  if (dedupeIndex?.isDuplicate(url, '')) {
    logger.info({ url }, 'Skipping sitemap story whose link is already known from a recent run');
    return false;
  }
  try {
    const pageResponse = await fetchWithRetry(
      url,
      { timeout: 10000, headers: { 'User-Agent': USER_AGENT } },
      { deadlineMs: deadlineAt },
    );
    const html = readBody(pageResponse.data);
    const page$ = cheerio.load(html);
    const title = page$('meta[property="og:title"]').attr('content') || page$('title').text().trim() || 'Untitled';
    if (dedupeIndex?.isDuplicate(url, title)) {
      logger.info({ url, title }, 'Skipping sitemap story that duplicates a recent story from another source');
      return false;
    }
    const metaDescription =
      page$('meta[property="og:description"]').attr('content') ||
      page$('meta[name="description"]').attr('content') ||
      '';
    const imageUrl = page$('meta[property="og:image"]').attr('content') || null;
    const author =
      page$('meta[property="article:author"]').attr('content') || page$('.entry-author a').text().trim() || source.name;
    const pubDateRaw =
      page$('meta[property="article:published_time"]').attr('content') ||
      page$('time.entry-date').attr('datetime') ||
      '';
    const published = parsePublishedDate(pubDateRaw);
    const paragraphs = extractArticleParagraphs(html, source.contentSelector).filter((text) => text.length > 40);
    const description = (metaDescription || summarizeParagraphs(paragraphs) || '').slice(0, 500);
    // No body found means an empty row, never a fabricated summary paragraph.
    const contentSource = paragraphs.length > 0 ? 'page' : 'empty';
    const contentAttempts = contentSource === 'empty' ? 1 : 0;

    await prisma.article.upsert({
      where: { link: url },
      update: {},
      create: {
        title: title.slice(0, 500),
        link: url,
        pubDate: published.date,
        pubDateSource: published.source,
        pubDateRaw: published.raw,
        author: author.slice(0, 200),
        description,
        category: [],
        topics: [],
        teams: tagsForText(title.slice(0, 500), description),
        imageUrl,
        paragraphs,
        contentSource,
        contentAttempts,
        lastContentAttemptAt: contentAttempts > 0 ? new Date() : null,
        source: source.name,
      },
    });
    dedupeIndex?.add(url, title);
    return true;
  } catch (itemErr) {
    logger.warn({ url, error: itemErr }, 'Sitemap item scrape failed');
    return false;
  }
}

/**
 * Walks page 1..N to catch recent posts (converging on known pages, 304 or an
 * unchanged lastmod high-water), then resumes the persisted archive cursor a
 * few pages per run so older articles are gradually backfilled without always
 * re-scanning the same newest window.
 */
async function scrapeSitemapSource(
  source: SitemapSourceConfig,
  deadlineAt: number,
  cache: IngestionCacheState,
  maxIngest: number,
  dedupeIndex?: DedupeIndex,
): Promise<number> {
  let ingested = 0;
  const existingLinks = await loadExistingLinks(source.name, deadlineAt);
  const state: SitemapCursorState = cache.sitemaps[source.name] ?? {
    newest_lastmod: null,
    archive_page: 1,
    archive_complete: false,
  };
  cache.sitemaps[source.name] = state;

  const visitedPages = new Set<number>();
  let consecutiveKnownPages = 0;
  let skipArchive = false;

  for (let page = 1; page <= SITEMAP_MAX_PAGES; page++) {
    if (Date.now() >= deadlineAt) {
      logger.warn({ page, deadlineAt }, 'Ingestion deadline reached; skipping remaining sitemap pages');
      return ingested;
    }

    const result = await readSitemapPage(source, page, deadlineAt, cache);
    if (result.status === 'not-modified') {
      visitedPages.add(page);
      break;
    }
    if (result.status === 'end') {
      state.archive_complete = true;
      skipArchive = true;
      break;
    }
    if (result.status === 'error') {
      skipArchive = true;
      break;
    }
    visitedPages.add(page);
    if (result.entries.length === 0) {
      logger.info({ page }, 'Sitemap page has no URLs; reached end of sitemap');
      state.archive_complete = true;
      skipArchive = true;
      break;
    }

    const entries = result.entries;
    const urls = entries.map((entry) => normalizeArticleUrl(entry.loc));
    const unknownUrls = urls.filter((url) => !existingLinks.has(url));

    if (page === 1) {
      const pageMax = maxLastmodOf(entries);
      const previousNewest = state.newest_lastmod;
      if (pageMax !== null) {
        state.newest_lastmod = previousNewest === null ? pageMax : Math.max(previousNewest, pageMax);
      }
      if (previousNewest !== null && pageMax !== null && pageMax <= previousNewest && unknownUrls.length === 0) {
        logger.info({ page }, 'Sitemap page 1 unchanged (lastmod high-water); stopping walk');
        break;
      }
    }

    if (unknownUrls.length === 0) {
      consecutiveKnownPages++;
      logger.info({ page, consecutiveKnownPages }, 'Sitemap page fully known');
      if (consecutiveKnownPages >= SITEMAP_KNOWN_PAGES_BEFORE_STOP) {
        logger.info({ page }, 'Sitemap converged (consecutive fully-known pages); stopping walk');
        break;
      }
      continue;
    }
    consecutiveKnownPages = 0;
    logger.info({ page, totalUrls: urls.length, newUrls: unknownUrls.length }, 'Sitemap page found URLs');

    for (const url of unknownUrls) {
      if (existingLinks.has(url)) continue;
      if (ingested >= maxIngest) {
        logger.info({ ingested }, 'Sitemap ingest cap reached; remaining articles will be picked up on later runs');
        return ingested;
      }
      if (Date.now() >= deadlineAt) {
        logger.warn({ ingested, deadlineAt }, 'Ingestion deadline reached; skipping remaining sitemap items');
        return ingested;
      }
      if (await ingestSitemapUrl(url, source, deadlineAt, dedupeIndex)) {
        existingLinks.add(url);
        ingested++;
      }
    }
  }

  if (skipArchive || state.archive_complete) return ingested;

  for (let checked = 0; checked < SITEMAP_ARCHIVE_PAGES_PER_RUN; checked++) {
    if (Date.now() >= deadlineAt) {
      logger.warn({ deadlineAt }, 'Ingestion deadline reached; skipping sitemap archive walk');
      break;
    }
    if (ingested >= maxIngest) {
      logger.info({ ingested }, 'Sitemap ingest cap reached; remaining articles will be picked up on later runs');
      break;
    }
    while (visitedPages.has(state.archive_page)) state.archive_page += 1;
    if (state.archive_page > SITEMAP_MAX_PAGES) {
      state.archive_complete = true;
      break;
    }

    const page = state.archive_page;
    const result = await readSitemapPage(source, page, deadlineAt, cache);
    if (result.status === 'end') {
      state.archive_complete = true;
      logger.info({ page, source: source.name }, 'Sitemap archive complete');
      break;
    }
    if (result.status === 'error') break;
    if (result.status === 'not-modified') {
      state.archive_page = page + 1;
      continue;
    }
    if (result.entries.length === 0) {
      state.archive_complete = true;
      break;
    }

    const unknownUrls = result.entries
      .map((entry) => normalizeArticleUrl(entry.loc))
      .filter((url) => !existingLinks.has(url));
    logger.info(
      { page, totalUrls: result.entries.length, newUrls: unknownUrls.length },
      'Sitemap archive page inspected',
    );

    let capReached = false;
    for (const url of unknownUrls) {
      if (existingLinks.has(url)) continue;
      if (ingested >= maxIngest) {
        logger.info({ ingested }, 'Sitemap ingest cap reached; remaining articles will be picked up on later runs');
        capReached = true;
        break;
      }
      if (Date.now() >= deadlineAt) {
        logger.warn({ ingested, deadlineAt }, 'Ingestion deadline reached; skipping remaining sitemap items');
        return ingested;
      }
      if (await ingestSitemapUrl(url, source, deadlineAt, dedupeIndex)) {
        existingLinks.add(url);
        ingested++;
      }
    }
    if (capReached) return ingested;
    state.archive_page = page + 1;
  }

  return ingested;
}

/**
 * Scrape configured WordPress sitemaps for article URLs that may have been
 * missed by the RSS feed. Each source keeps a persisted archive cursor and
 * conditional-GET validators in `runtime_state` (`ingestion_cache`).
 */
export async function scrapeTelegraphFromSitemap(
  deadlineAt: number,
  cache: IngestionCacheState = createIngestionCacheState(),
  dedupeIndex?: DedupeIndex,
): Promise<number> {
  let ingested = 0;
  try {
    if (Date.now() >= deadlineAt) {
      logger.warn({ deadlineAt }, 'Ingestion deadline reached; skipping sitemap walk');
      return 0;
    }

    for (const source of SIERRA_LEONE_SITEMAP_SOURCES) {
      if (Date.now() >= deadlineAt) {
        logger.warn({ deadlineAt }, 'Ingestion deadline reached; skipping sitemap walk');
        break;
      }
      const remaining = SITEMAP_MAX_INGEST_PER_RUN - ingested;
      if (remaining <= 0) break;
      ingested += await scrapeSitemapSource(source, deadlineAt, cache, remaining, dedupeIndex);
    }

    logger.info({ ingested }, 'Sitemap scrape complete');
  } catch (err) {
    logger.error({ err }, 'Sitemap scrape failed');
  }
  return ingested;
}
