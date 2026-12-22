import { Router, Request, Response } from 'express';
import { prisma } from '../db.js';
import logger from '../logger.js';
import { positiveIntFromEnv, runtimeMetrics } from '../observability.js';
import { getSourceHealthSnapshot } from '../services/source-health-store.js';
import { acknowledgeImageBackfill, imageBackfillSnapshot } from '../services/image-metrics.js';
import { getRuntimeState, putRuntimeState } from '../services/runtime-state.js';
import { getIngestionRunSummary } from '../services/ingestion/run-summary.js';
import { SCOPES } from '../auth/apiKeys.js';
import { hasScope, requireScopes } from '../auth/authorize.js';

const router = Router();

const DEFAULT_FRESHNESS_MAX_AGE_MS = 7_200_000; // 2 hours

/** Maximum acceptable ingestion lag before freshness is flagged stale (env-configurable). */
function freshnessMaxAgeMs(): number {
  return positiveIntFromEnv(process.env.FRESHNESS_MAX_AGE_MS, DEFAULT_FRESHNESS_MAX_AGE_MS);
}

interface Freshness {
  latest_ingested_at: string | null;
  lag_seconds: number | null;
  stale: boolean;
}

/**
 * Freshness of a dataset, based on the latest `createdAt` (ingestion time).
 *
 * No ingested rows => `latest_ingested_at` and `lag_seconds` are null and
 * `stale` is true: absence of data is not evidence that the pipeline is healthy,
 * so an empty/first-run database must page an operator instead of looking fresh.
 */
function freshness(latestIngestedAt: Date | null | undefined): Freshness {
  if (!latestIngestedAt) {
    return { latest_ingested_at: null, lag_seconds: null, stale: true };
  }
  const lagMs = Math.max(0, Date.now() - latestIngestedAt.getTime());
  return {
    latest_ingested_at: latestIngestedAt.toISOString(),
    lag_seconds: Math.round(lagMs / 1000),
    stale: lagMs > freshnessMaxAgeMs(),
  };
}

/**
 * @swagger
 * /api/stats:
 *   get:
 *     summary: Aggregated metrics and database freshness stats
 *     description: Full operator view. `/v1/stats` returns a sanitized projection of this.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Active content statistics across articles/videos, archived counters, runtime metrics, freshness, image backfill and the last ingestion run summary
 *       401:
 *         description: Unauthorized
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const [
      totalArticles,
      archivedArticles,
      articlesBySource,
      latestArticle,
      latestArticleIngested,
      missingDateArticles,
      emptyContentArticles,
      totalVideos,
      archivedVideos,
      videosByChannel,
      latestVideo,
      latestVideoIngested,
      missingDateVideos,
    ] = await Promise.all([
      prisma.article.count({ where: { archivedAt: null } }),
      prisma.article.count({ where: { archivedAt: { not: null } } }),
      prisma.article.groupBy({
        by: ['source'],
        where: { archivedAt: null },
        _count: { source: true },
      }),
      prisma.article.findFirst({
        where: { archivedAt: null },
        orderBy: { pubDate: 'desc' },
        select: { pubDate: true },
      }),
      prisma.article.findFirst({
        where: { archivedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      prisma.article.count({ where: { pubDateSource: 'missing', archivedAt: null } }),
      prisma.article.count({ where: { contentSource: { in: ['empty', 'summary'] }, archivedAt: null } }),
      prisma.video.count({ where: { archivedAt: null } }),
      prisma.video.count({ where: { archivedAt: { not: null } } }),
      prisma.video.groupBy({
        by: ['channelTitle'],
        where: { archivedAt: null },
        _count: { channelTitle: true },
      }),
      prisma.video.findFirst({
        where: { archivedAt: null },
        orderBy: { publishedAt: 'desc' },
        select: { publishedAt: true },
      }),
      prisma.video.findFirst({
        where: { archivedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      prisma.video.count({ where: { publishedAtSource: 'missing', archivedAt: null } }),
    ]);

    const articleSourceCounts: Record<string, number> = {};
    for (const group of articlesBySource) {
      articleSourceCounts[group.source] = group._count.source;
    }

    const videoChannelCounts: Record<string, number> = {};
    for (const group of videosByChannel) {
      videoChannelCounts[group.channelTitle] = group._count.channelTitle;
    }

    res.set('Cache-Control', 'private, max-age=60');
    const payload = {
      status: 'ok',
      timestamp: new Date().toISOString(),
      runtime: runtimeMetrics(),
      ingestion: await getIngestionRunSummary(),
      image_backfill: (await getRuntimeState('image_backfill')) ?? imageBackfillSnapshot(),
      articles: {
        total: totalArticles,
        archived: archivedArticles,
        by_source: articleSourceCounts,
        latest_pub_date: latestArticle?.pubDate ?? null,
        latest_ingested_at: latestArticleIngested?.createdAt ?? null,
        missing_date: missingDateArticles,
        empty_content: emptyContentArticles,
      },
      videos: {
        total: totalVideos,
        archived: archivedVideos,
        by_channel: videoChannelCounts,
        latest_published_at: latestVideo?.publishedAt ?? null,
        latest_ingested_at: latestVideoIngested?.createdAt ?? null,
        missing_date: missingDateVideos,
      },
      freshness: {
        articles: freshness(latestArticleIngested?.createdAt),
        videos: freshness(latestVideoIngested?.createdAt),
      },
    };

    // `/v1/stats` also mounts this router for `v1:read` customers. They get the
    // public projection only: runtime, run history, image backfill and the
    // per-source/quality counters describe our infrastructure, not the API.
    if (!hasScope(req.auth, SCOPES.INTERNAL_READ)) {
      res.json({
        status: payload.status,
        timestamp: payload.timestamp,
        articles: {
          total: payload.articles.total,
          latest_pub_date: payload.articles.latest_pub_date,
          latest_ingested_at: payload.articles.latest_ingested_at,
        },
        videos: {
          total: payload.videos.total,
          latest_published_at: payload.videos.latest_published_at,
          latest_ingested_at: payload.videos.latest_ingested_at,
        },
        freshness: payload.freshness,
      });
      return;
    }

    res.json(payload);
  } catch (error) {
    logger.error(error, 'Failed to retrieve stats');
    res.status(500).json({ error: 'Failed to retrieve system statistics' });
  }
});

/**
 * @swagger
 * /api/stats/sources:
 *   get:
 *     summary: Per-source ingestion health and backoff state
 *     description: Internal operator view. Requires the internal:read scope.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Persisted health of each news feed and video channel seen by the worker
 *       403:
 *         description: Credential lacks internal:read
 */
router.get('/sources', requireScopes(SCOPES.INTERNAL_READ), async (_req: Request, res: Response) => {
  try {
    res.json(await getSourceHealthSnapshot());
  } catch (error) {
    logger.error(error, 'Failed to read source health');
    res.status(500).json({ error: 'Failed to read source health' });
  }
});

/**
 * Acknowledge the image-backfill alert: clears the stuck counter and the
 * dead-letter list, then persists the reset so the next worker run does not
 * resurrect the old alert from runtime_state.
 */
router.post('/image-backfill/ack', requireScopes(SCOPES.INTERNAL_READ), async (_req: Request, res: Response) => {
  try {
    const snapshot = acknowledgeImageBackfill();
    await putRuntimeState('image_backfill', snapshot);
    res.json({ image_backfill: snapshot });
  } catch (error) {
    logger.error(error, 'Failed to acknowledge image backfill alert');
    res.status(500).json({ error: 'Failed to acknowledge image backfill alert' });
  }
});

export default router;
