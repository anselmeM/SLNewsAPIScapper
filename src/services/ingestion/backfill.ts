import { prisma } from '../../db.js';
import type { ImageBackfillFailure, ImageBackfillStats } from '../image-metrics.js';
import {
  evaluateImageBackfillAlert,
  imageBackfillLimits,
  imageBackfillSnapshot,
  recordImageBackfill,
} from '../image-metrics.js';
import { getRuntimeState, putRuntimeState } from '../runtime-state.js';
import { probeAndFingerprint } from '../image-pipeline.js';
import logger from '../../logger.js';
import {
  canRepairContent,
  contentSelectorForSource,
  fetchArticlePage,
  fetchArticlePageImage,
  finalizeImageUrl,
} from './content.js';
import type { ContentRepairContext, ContentRepairResult } from './types.js';

const MAX_CONTENT_REPAIRS_PER_RUN = 5;
const MAX_CONTENT_ATTEMPTS = 3;

/** Rotation offset for the two image sweeps, so a stuck row cannot starve older ones. */
const BACKFILL_CURSOR_KEY = 'image_backfill_cursor';

interface BackfillCursor {
  missing: number;
  stale: number;
}

async function readBackfillCursor(): Promise<BackfillCursor> {
  const stored = await getRuntimeState<Partial<BackfillCursor>>(BACKFILL_CURSOR_KEY);
  const offset = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  return { missing: offset(stored?.missing), stale: offset(stored?.stale) };
}

/** Bounded sweep: fill empty images and bust stale image URLs on recent rows. */
export async function backfillImages(deadlineAt: number): Promise<ImageBackfillStats | null> {
  if (Date.now() >= deadlineAt) return null;
  const startedAt = Date.now();
  const missingWhere = {
    imageUrl: null,
    archivedAt: null,
    createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
  };
  const staleWhere = {
    imageUrl: { not: null },
    archivedAt: null,
    createdAt: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
    // Fingerprinted URLs were already validated; excluding them in the query
    // keeps them from filling the batch (they used to be skipped only after
    // being fetched, so older rows were never reached).
    NOT: { imageUrl: { contains: 'v=' } },
  };
  const [missingTotal, staleTotal] = await Promise.all([
    prisma.article.count({ where: missingWhere }),
    prisma.article.count({ where: staleWhere }),
  ]);
  const limits = imageBackfillLimits(missingTotal);
  // Rotate through the candidate set: a permanently failing row consumes one
  // slot per pass instead of the same first slots every run, so older eligible
  // rows are eventually processed.
  const cursor = await readBackfillCursor();
  const missingSkip = missingTotal > 0 ? cursor.missing % missingTotal : 0;
  const staleSkip = staleTotal > 0 ? cursor.stale % staleTotal : 0;

  const missing = await prisma.article.findMany({
    where: missingWhere,
    orderBy: { id: 'asc' },
    skip: missingSkip,
    take: limits.missing,
    select: { id: true, link: true },
  });
  let filled = 0;
  const failures: ImageBackfillFailure[] = [];
  for (const article of missing) {
    if (Date.now() >= deadlineAt) break;
    const pageImage = await fetchArticlePageImage(article.link);
    const final = await finalizeImageUrl(pageImage);
    if (!final) {
      failures.push({
        url: article.link,
        reason: pageImage === null ? 'no-page-image' : 'probe-rejected',
        at: Date.now(),
      });
      continue;
    }
    await prisma.article.update({ where: { id: article.id }, data: { imageUrl: final } });
    filled += 1;
  }

  const stale = await prisma.article.findMany({
    where: staleWhere,
    orderBy: { id: 'asc' },
    skip: staleSkip,
    take: limits.revalidate,
    select: { id: true, imageUrl: true },
  });
  let revalidated = 0;
  for (const article of stale) {
    if (Date.now() >= deadlineAt) break;
    if (!article.imageUrl || article.imageUrl.includes('v=')) continue;
    const probe = await probeAndFingerprint(article.imageUrl);
    if (!probe.ok) {
      failures.push({
        url: article.imageUrl,
        reason: probe.reason ?? 'probe-failed',
        at: Date.now(),
      });
      // An unsafe image is not a transient failure: clear it so the API never
      // serves a URL that the SSRF guard rejected.
      if (probe.reason === 'unsafe') {
        await prisma.article.update({ where: { id: article.id }, data: { imageUrl: null } });
      }
      continue;
    }
    if (probe.url !== article.imageUrl) {
      await prisma.article.update({ where: { id: article.id }, data: { imageUrl: probe.url } });
      revalidated += 1;
    }
  }
  await putRuntimeState(BACKFILL_CURSOR_KEY, {
    missing: missingSkip + missing.length,
    stale: staleSkip + stale.length,
  } satisfies BackfillCursor);
  const missingRemaining = Math.max(0, missingTotal - filled);
  const previous = await getRuntimeState<ImageBackfillStats>('image_backfill');
  const alertState = evaluateImageBackfillAlert({ missingRemaining, previous });
  recordImageBackfill({
    filled,
    revalidated,
    missingRemaining,
    limits,
    durationMs: Date.now() - startedAt,
    stuckRuns: alertState.stuck_runs,
    alert: alertState.alert,
    alertReason: alertState.alert_reason,
    failures,
  });
  await putRuntimeState('image_backfill', imageBackfillSnapshot());
  if (alertState.alert) {
    logger.error(
      { missingRemaining, stuckRuns: alertState.stuck_runs, reason: alertState.alert_reason },
      'Image backfill backlog is stuck',
    );
  }
  logger.info({ filled, revalidated, limits }, 'Image backfill complete');
  return imageBackfillSnapshot();
}

/**
 * Bounded repair sweep for rows stored without a body. Runs after the feed pass
 * (which repairs candidates it happens to see) and before the sitemap walk.
 * One query, at most MAX_CONTENT_REPAIRS_PER_RUN page fetches, per-row failure
 * isolation and the shared run deadline.
 */
export async function repairMissingContent(context: ContentRepairContext): Promise<ContentRepairResult> {
  const result: ContentRepairResult = { attempted: 0, repaired: 0, deadline_reached: false };
  if (!canRepairContent(context)) {
    result.deadline_reached = Date.now() >= context.deadlineAt;
    return result;
  }

  let candidates: Array<{ id: number; link: string; source: string }>;
  try {
    candidates = await prisma.article.findMany({
      where: {
        contentSource: { in: ['empty', 'summary'] },
        contentAttempts: { lt: MAX_CONTENT_ATTEMPTS },
        archivedAt: null,
      },
      orderBy: { createdAt: 'asc' },
      take: MAX_CONTENT_REPAIRS_PER_RUN,
      select: { id: true, link: true, source: true },
    });
  } catch (err) {
    logger.error({ err }, 'Failed to load articles needing content repair');
    return result;
  }

  for (const article of candidates) {
    if (!canRepairContent(context)) {
      result.deadline_reached = Date.now() >= context.deadlineAt;
      logger.info(
        { repaired: context.repairs },
        'Content repair budget exhausted; remaining rows wait for a later run',
      );
      return result;
    }

    try {
      context.repairs++;
      result.attempted++;
      const page = await fetchArticlePage(article.link, contentSelectorForSource(article.source));

      if (page.paragraphs.length > 0) {
        await prisma.article.update({
          where: { id: article.id },
          data: {
            paragraphs: page.paragraphs,
            contentSource: 'page',
            contentAttempts: 0,
            lastContentAttemptAt: new Date(),
          },
        });
        result.repaired++;
        logger.info({ id: article.id, link: article.link }, 'Repaired missing article content');
      } else {
        await prisma.article.update({
          where: { id: article.id },
          data: {
            contentSource: 'empty',
            contentAttempts: { increment: 1 },
            lastContentAttemptAt: new Date(),
          },
        });
        logger.warn({ id: article.id, link: article.link }, 'Content repair attempt found no body');
      }
    } catch (err) {
      logger.warn({ id: article.id, link: article.link, err }, 'Content repair failed');
    }
  }
  return result;
}
