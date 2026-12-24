import Parser from 'rss-parser';
import { prisma } from '../../db.js';
import { SIERRA_LEONE_SOURCES } from '../../config/sources.js';
import type { DedupeIndex } from '../dedupe.js';
import { recordSourceFailure, recordSourceSuccess, shouldSkipSource } from '../source-health.js';
import { USER_AGENT, fetchWithRetry } from '../../utils/http.js';
import { mapWithConcurrency } from '../../utils/concurrency.js';
import { scraperConcurrency } from '../../config/scraper-tuning.js';
import { parsePublishedDate } from '../../utils/dates.js';
import logger from '../../logger.js';
import { conditionalHeaders, createIngestionCacheState, forgetValidator, rememberValidator } from './cache.js';
import type { IngestionCacheState } from './cache.js';
import { topicsForCategories } from '../../config/taxonomy.js';
import { tagsForText } from '../team-tags.js';
import {
  canRepairContent,
  contentRepairUpdate,
  contentSelectorForSource,
  extractDescription,
  extractRealLink,
  fetchArticlePage,
  fetchArticlePageImage,
  finalizeImageUrl,
  getFeedContentHtml,
  needsContentRepair,
  paragraphsFromHtml,
  resolveFeedImage,
  summarizeParagraphs,
} from './content.js';
import type {
  ContentRepairContext,
  ExistingArticleMeta,
  FeedItem,
  FeedPassResult,
  IngestionRunContext,
  PendingItem,
} from './types.js';

const parser = new Parser();
const MAX_IMAGE_FETCHES_PER_RUN = 10;
const BACKFILL_BUDGET_MS = 60_000;
const FEED_TIMEOUT_MS = 15_000;

function canFetchImage(context: IngestionRunContext): boolean {
  return context.imageFetches < MAX_IMAGE_FETCHES_PER_RUN && Date.now() - context.startedAt < BACKFILL_BUDGET_MS;
}

function pendingFeedItems(items: FeedItem[]): PendingItem[] {
  const pending: PendingItem[] = [];
  for (const feedItem of items) {
    if (!feedItem.link || !feedItem.title) continue;
    pending.push({
      item: feedItem,
      link: extractRealLink(feedItem.link),
      title: feedItem.title,
    });
  }
  return pending;
}

/**
 * Cross-source dedupe: compare against the DB and PRIOR sources only. Comparing
 * inside one feed would suppress legitimate near-identical headlines from the
 * same publisher, so the index is snapshotted first and accepted items are
 * added after the pass.
 */
function dedupePending(sourceName: string, pending: PendingItem[], index: DedupeIndex): PendingItem[] {
  const sourceIndex = index.snapshot();
  const accepted: PendingItem[] = [];
  for (const item of pending) {
    if (sourceIndex.isDuplicate(item.link, item.title)) {
      logger.info({ source: sourceName, title: item.title }, 'Skipping duplicate story already ingested');
      continue;
    }
    accepted.push(item);
  }
  for (const item of accepted) index.add(item.link, item.title);
  return accepted;
}

async function loadExisting(links: string[]): Promise<Map<string, ExistingArticleMeta>> {
  const existingByLink = new Map<string, ExistingArticleMeta>();
  if (links.length === 0) return existingByLink;
  const existingArticles = await prisma.article.findMany({
    where: { link: { in: links } },
    select: {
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
    },
  });
  for (const article of existingArticles) existingByLink.set(article.link, article);
  return existingByLink;
}

async function updateExistingArticle(
  existing: ExistingArticleMeta,
  item: FeedItem,
  link: string,
  title: string,
  context: IngestionRunContext,
  contentRepairs: ContentRepairContext,
): Promise<boolean> {
  // Soft-archived rows are operator takedowns: keep the row as dedupe memory
  // and never mutate or resurrect it from a feed.
  if (existing.archivedAt) return false;
  const updateData: Record<string, unknown> = {};

  if (!existing.imageUrl) {
    const feedHtml = getFeedContentHtml(item);
    const feedImage = resolveFeedImage(link, feedHtml);
    if (feedImage) {
      const final = await finalizeImageUrl(feedImage);
      if (final) updateData.imageUrl = final;
    } else if (canFetchImage(context)) {
      context.imageFetches++;
      const final = await finalizeImageUrl(await fetchArticlePageImage(link));
      if (final) updateData.imageUrl = final;
    }
  }

  if (!existing.description) {
    const description = extractDescription(item);
    if (description) updateData.description = description;
  }

  const itemCategories = item.categories && item.categories.length > 0 ? item.categories : null;
  let effectiveCategories = existing.category;
  if (existing.category.length === 0 && itemCategories) {
    updateData.category = itemCategories;
    effectiveCategories = itemCategories;
  }
  const desiredTopics = topicsForCategories(effectiveCategories);
  const existingTopics = existing.topics ?? [];
  if (
    desiredTopics.length !== existingTopics.length ||
    desiredTopics.some((topic, index) => topic !== existingTopics[index])
  ) {
    updateData.topics = desiredTopics;
  }

  // Recently ingested stories can still change at the publisher (corrected
  // headlines, expanded feed summaries/bodies); refresh those without touching
  // the original publication date or older archived rows.
  const recent = existing.createdAt !== undefined && existing.createdAt.getTime() >= Date.now() - 24 * 60 * 60 * 1000;
  if (recent) {
    if (title.trim() && title.trim() !== existing.title) {
      updateData.title = title.trim().slice(0, 500);
    }
    const itemDescription = extractDescription(item);
    if (itemDescription && existing.description && itemDescription !== existing.description) {
      updateData.description = itemDescription;
    }
    const feedParagraphs = paragraphsFromHtml(getFeedContentHtml(item));
    if (feedParagraphs.length > existing.paragraphs.length && existing.contentSource !== 'page') {
      updateData.paragraphs = feedParagraphs;
      updateData.contentSource = 'feed';
      updateData.contentAttempts = 0;
      updateData.lastContentAttemptAt = new Date();
    }
  }

  // Repair bodies that were stored empty (or legacy 'summary') while we already
  // have the feed item's article in hand.
  if (needsContentRepair(existing) && canRepairContent(contentRepairs)) {
    contentRepairs.repairs++;
    const page = await fetchArticlePage(link, contentSelectorForSource(existing.source));
    Object.assign(updateData, contentRepairUpdate(page, existing, updateData.imageUrl !== undefined));
    if (!existing.description && updateData.description === undefined) {
      const fallbackDescription = page.description ?? summarizeParagraphs(page.paragraphs);
      if (fallbackDescription) updateData.description = fallbackDescription;
    }
  }

  const effectiveTitle = typeof updateData.title === 'string' ? updateData.title : existing.title;
  const effectiveDescription =
    typeof updateData.description === 'string' ? updateData.description : existing.description;
  const desiredTeams = tagsForText(effectiveTitle, effectiveDescription);
  const existingTeams = existing.teams ?? [];
  if (
    desiredTeams.length !== existingTeams.length ||
    desiredTeams.some((team, index) => team !== existingTeams[index])
  ) {
    updateData.teams = desiredTeams;
  }

  if (Object.keys(updateData).length > 0) {
    await prisma.article.update({ where: { id: existing.id }, data: updateData });
    logger.trace({ id: existing.id, title: title.slice(0, 50) }, 'Backfilled article meta');
    return true;
  }
  return false;
}

async function createArticle(
  item: FeedItem,
  link: string,
  title: string,
  sourceName: string,
  sourceSelector: string,
): Promise<void> {
  logger.info({ title }, 'Ingesting article');

  // One request for both paragraphs and og:image.
  const page = await fetchArticlePage(link, sourceSelector);
  const feedHtml = getFeedContentHtml(item);
  const feedParagraphs = paragraphsFromHtml(feedHtml);
  const paragraphs = page.paragraphs.length > 0 ? page.paragraphs : feedParagraphs;
  const contentSource = page.paragraphs.length > 0 ? 'page' : feedParagraphs.length > 0 ? 'feed' : 'empty';
  const contentAttempts = contentSource === 'empty' ? 1 : 0;
  // Prefer the feed image (free); fall back to the page og:image.
  const imageUrl = await finalizeImageUrl(resolveFeedImage(link, feedHtml) ?? page.imageUrl);
  const description = extractDescription(item) ?? page.description ?? summarizeParagraphs(paragraphs);
  const published = parsePublishedDate(item.pubDate);

  // Upsert instead of create: if an overlapping scrape run ingested this link
  // in the meantime, this becomes a no-op instead of a unique-constraint crash.
  await prisma.article.upsert({
    where: { link },
    update: {},
    create: {
      title,
      link,
      pubDate: published.date,
      pubDateSource: published.source,
      pubDateRaw: published.raw,
      author: item.creator || sourceName,
      description,
      category: item.categories || [],
      topics: topicsForCategories(item.categories || []),
      teams: tagsForText(title, description),
      imageUrl,
      paragraphs,
      contentSource,
      contentAttempts,
      lastContentAttemptAt: contentAttempts > 0 ? new Date() : null,
      source: sourceName,
    },
  });
}

async function ingestSource(
  source: (typeof SIERRA_LEONE_SOURCES)[number],
  context: IngestionRunContext,
  dedupeIndex: DedupeIndex,
  cache: IngestionCacheState,
): Promise<{ created: number; updated: number; failed_items: number; not_modified: boolean }> {
  logger.info({ source: source.name }, 'Checking feed');
  const feedResponse = await fetchWithRetry(
    source.feedUrl,
    {
      timeout: FEED_TIMEOUT_MS,
      headers: {
        'User-Agent': USER_AGENT,
        ...conditionalHeaders(cache.validators[source.feedUrl]),
      },
    },
    { acceptNotModified: true },
  );
  if (feedResponse.status === 304) {
    recordSourceSuccess(source.name);
    logger.info({ source: source.name }, 'Feed not modified (304); skipping parse');
    return { created: 0, updated: 0, failed_items: 0, not_modified: true };
  }
  let feed: Awaited<ReturnType<typeof parser.parseString>>;
  try {
    feed = await parser.parseString(String(feedResponse.data));
  } catch (parseError) {
    // Remembering a validator for a body that failed to parse would turn every
    // later run into a 304 "success" and the feed would never be retried.
    forgetValidator(cache, source.feedUrl);
    throw parseError;
  }
  // Only a successfully parsed body may be remembered.
  rememberValidator(cache, source.feedUrl, feedResponse.headers);
  recordSourceSuccess(source.name);

  const pendingItems = dedupePending(source.name, pendingFeedItems(feed.items as FeedItem[]), dedupeIndex);
  const existingByLink = await loadExisting(pendingItems.map((pending) => pending.link));
  const counts = { created: 0, updated: 0, failed_items: 0, not_modified: false };

  // Dedupe decisions were made before this loop; page/DB work within the source
  // can run with bounded concurrency while per-host pacing spaces requests.
  await mapWithConcurrency(pendingItems, scraperConcurrency(), async ({ item, link, title }) => {
    try {
      const existing = existingByLink.get(link);
      if (existing) {
        const updated = await updateExistingArticle(existing, item, link, title, context, context.contentRepairs);
        if (updated) counts.updated += 1;
        return;
      }
      await createArticle(item, link, title, source.name, source.contentSelector);
      counts.created += 1;
    } catch (itemError) {
      counts.failed_items += 1;
      logger.warn({ title, error: itemError }, 'Error ingesting article');
    }
  });
  if (counts.failed_items > 0) {
    // A stored validator would make the next run a 304 and skip the items that
    // failed, so drop it and let the unchanged feed be re-read.
    forgetValidator(cache, source.feedUrl);
  }
  return counts;
}

/** One pass over every configured RSS source, sharing the run's budgets. */
export async function ingestFeeds(
  context: IngestionRunContext,
  dedupeIndex: DedupeIndex,
  cache: IngestionCacheState = createIngestionCacheState(),
): Promise<FeedPassResult> {
  const totals: FeedPassResult = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    not_modified: 0,
    created: 0,
    updated: 0,
    failed_items: 0,
    deadline_reached: false,
  };
  for (const source of SIERRA_LEONE_SOURCES) {
    if (Date.now() >= context.deadlineAt) {
      totals.deadline_reached = true;
      logger.warn(
        { source: source.name, deadlineAt: context.deadlineAt },
        'Ingestion deadline reached; skipping remaining article feeds',
      );
      break;
    }

    if (shouldSkipSource(source.name)) {
      totals.skipped += 1;
      logger.warn({ source: source.name }, 'Skipping feed during backoff');
      continue;
    }

    totals.attempted += 1;
    try {
      const counts = await ingestSource(source, context, dedupeIndex, cache);
      totals.succeeded += 1;
      if (counts.not_modified) totals.not_modified += 1;
      totals.created += counts.created;
      totals.updated += counts.updated;
      totals.failed_items += counts.failed_items;
    } catch (feedError) {
      totals.failed += 1;
      recordSourceFailure(source.name, feedError);
      logger.error({ source: source.name, error: feedError }, 'Error reading feed');
    }
  }
  return totals;
}
