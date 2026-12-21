import Parser from 'rss-parser';
import { SIERRA_LEONE_SOURCES, type NewsSourceConfig } from '../config/sources.js';
import { SIERRA_LEONE_VIDEO_SOURCES, getYouTubeFeedUrl, type VideoSourceConfig } from '../config/video-sources.js';
import { SIERRA_LEONE_SITEMAP_SOURCES, type SitemapSourceConfig } from '../config/sitemap-sources.js';
import { USER_AGENT, fetchWithRetry } from '../utils/http.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { parseYouTubeAtomFeed } from './youtube-feed.js';
import { parseSitemapEntries } from './ingestion/sitemap-parser.js';
import { extractRealLink, selectorHasParagraphs } from './ingestion/content.js';
import { parsePublishedDate } from '../utils/dates.js';

export type SourceCheckKind = 'news' | 'video' | 'sitemap';

export interface SourceCheckResult {
  kind: SourceCheckKind;
  name: string;
  url: string;
  ok: boolean;
  duration_ms: number;
  status?: number | null;
  item_count?: number;
  latest_published_at?: string | null;
  selector_ok?: boolean | null;
  error?: string;
}

export interface TextResponse {
  status: number;
  data: unknown;
  headers?: unknown;
}

export type SourceTextFetcher = (url: string, timeoutMs?: number) => Promise<TextResponse>;

export interface SourceCheckOptions {
  fetcher?: SourceTextFetcher;
  now?: () => number;
  timeoutMs?: number;
  /** Verify the configured content selector against the newest item (default true). */
  checkSample?: boolean;
  concurrency?: number;
  newsSources?: readonly NewsSourceConfig[];
  videoSources?: readonly VideoSourceConfig[];
  sitemapSources?: readonly SitemapSourceConfig[];
}

const parser = new Parser();
const DEFAULT_TIMEOUT_MS = 15_000;

async function defaultFetcher(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<TextResponse> {
  const response = await fetchWithRetry(
    url,
    { timeout: timeoutMs, headers: { 'User-Agent': USER_AGENT } },
    { retries: 1, deadlineMs: Date.now() + timeoutMs + 2_000 },
  );
  return { status: response.status, data: response.data, headers: response.headers };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function latestIsoFromValues(values: unknown[]): string | null {
  let max: number | null = null;
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const parsed = typeof value === 'number' ? value : Date.parse(String(value));
    if (Number.isNaN(parsed)) continue;
    if (max === null || parsed > max) max = parsed;
  }
  return max === null ? null : new Date(max).toISOString();
}

function latestPublishedIsoFromValues(values: unknown[]): string | null {
  let max: number | null = null;
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const parsed = parsePublishedDate(String(value));
    if (parsed.source === 'missing') continue;
    const time = parsed.date.getTime();
    if (max === null || time > max) max = time;
  }
  return max === null ? null : new Date(max).toISOString();
}

async function checkNewsSource(
  source: NewsSourceConfig,
  options: SourceCheckOptions,
  fetcher: SourceTextFetcher,
  now: () => number,
): Promise<SourceCheckResult> {
  const startedAt = now();
  try {
    const response = await fetcher(source.feedUrl, options.timeoutMs);
    const feed = await parser.parseString(String(response.data));
    const items = feed.items ?? [];
    const latest = latestPublishedIsoFromValues(items.flatMap((item) => [item.isoDate, item.pubDate]));
    let selectorOk: boolean | null = null;
    let error: string | undefined;

    if (items.length === 0) {
      error = 'feed returned no items';
    } else if (options.checkSample !== false) {
      const rawSampleLink = items.find((item) => typeof item.link === 'string' && item.link.trim())?.link?.trim();
      const sampleLink = rawSampleLink ? extractRealLink(rawSampleLink) : '';
      if (!sampleLink) {
        selectorOk = false;
        error = 'feed items have no sample link to verify the content selector';
      } else {
        try {
          const sample = await fetcher(sampleLink, options.timeoutMs);
          selectorOk = selectorHasParagraphs(String(sample.data), source.contentSelector);
          if (!selectorOk) error = `content selector matched no paragraphs on sample ${sampleLink}`;
        } catch (sampleError) {
          selectorOk = false;
          error = `sample article fetch failed: ${errorMessage(sampleError)}`;
        }
      }
    }

    return {
      kind: 'news',
      name: source.name,
      url: source.feedUrl,
      ok: error === undefined,
      duration_ms: Math.max(0, now() - startedAt),
      status: response.status,
      item_count: items.length,
      latest_published_at: latest,
      selector_ok: selectorOk,
      ...(error === undefined ? {} : { error }),
    };
  } catch (error) {
    return {
      kind: 'news',
      name: source.name,
      url: source.feedUrl,
      ok: false,
      duration_ms: Math.max(0, now() - startedAt),
      error: errorMessage(error),
    };
  }
}

async function checkVideoSource(
  source: VideoSourceConfig,
  options: SourceCheckOptions,
  fetcher: SourceTextFetcher,
  now: () => number,
): Promise<SourceCheckResult> {
  const startedAt = now();
  const url = getYouTubeFeedUrl(source.channelId);
  try {
    const response = await fetcher(url, options.timeoutMs);
    const videos = parseYouTubeAtomFeed(String(response.data), source.category);
    const latest = latestIsoFromValues(videos.map((video) => video.publishedAt));
    const ok = videos.length > 0;
    return {
      kind: 'video',
      name: source.name,
      url,
      ok,
      duration_ms: Math.max(0, now() - startedAt),
      status: response.status,
      item_count: videos.length,
      latest_published_at: latest,
      ...(ok ? {} : { error: 'video feed returned no entries' }),
    };
  } catch (error) {
    return {
      kind: 'video',
      name: source.name,
      url,
      ok: false,
      duration_ms: Math.max(0, now() - startedAt),
      error: errorMessage(error),
    };
  }
}

async function checkSitemapSource(
  source: SitemapSourceConfig,
  options: SourceCheckOptions,
  fetcher: SourceTextFetcher,
  now: () => number,
): Promise<SourceCheckResult> {
  const startedAt = now();
  const url = `${source.baseUrl}1.xml`;
  try {
    const response = await fetcher(url, options.timeoutMs);
    const entries = parseSitemapEntries(String(response.data));
    const latest = latestIsoFromValues(entries.map((entry) => entry.lastmod));
    const ok = entries.length > 0;
    return {
      kind: 'sitemap',
      name: source.name,
      url,
      ok,
      duration_ms: Math.max(0, now() - startedAt),
      status: response.status,
      item_count: entries.length,
      latest_published_at: latest,
      ...(ok ? {} : { error: 'sitemap page returned no entries' }),
    };
  } catch (error) {
    return {
      kind: 'sitemap',
      name: source.name,
      url,
      ok: false,
      duration_ms: Math.max(0, now() - startedAt),
      error: errorMessage(error),
    };
  }
}

/**
 * Validates every configured news feed, video channel and sitemap source.
 * News checks also fetch the newest item and assert the configured content
 * selector still yields paragraphs, so markup changes are caught before the
 * ingestions silently produce empty bodies.
 */
export async function checkConfiguredSources(options: SourceCheckOptions = {}): Promise<SourceCheckResult[]> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const now = options.now ?? Date.now;
  const tasks: Array<() => Promise<SourceCheckResult>> = [
    ...(options.newsSources ?? SIERRA_LEONE_SOURCES).map(
      (source) => () => checkNewsSource(source, options, fetcher, now),
    ),
    ...(options.videoSources ?? SIERRA_LEONE_VIDEO_SOURCES).map(
      (source) => () => checkVideoSource(source, options, fetcher, now),
    ),
    ...(options.sitemapSources ?? SIERRA_LEONE_SITEMAP_SOURCES).map(
      (source) => () => checkSitemapSource(source, options, fetcher, now),
    ),
  ];
  return mapWithConcurrency(tasks, options.concurrency ?? 3, (task) => task());
}
