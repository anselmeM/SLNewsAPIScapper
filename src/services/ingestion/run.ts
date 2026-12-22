import { prisma } from '../../db.js';
import { DedupeIndex } from '../dedupe.js';
import logger from '../../logger.js';
import { runSierraLeoneVideoIngestion } from '../video-scraper.js';
import { pruneSourceHealth } from '../source-health.js';
import { loadSourceHealth, saveSourceHealth } from '../source-health-store.js';
import { cleanupOldUsage } from '../housekeeping.js';
import { SIERRA_LEONE_SOURCES } from '../../config/sources.js';
import { SIERRA_LEONE_VIDEO_SOURCES } from '../../config/video-sources.js';
import { backfillImages, repairMissingContent } from './backfill.js';
import { loadIngestionCache, pruneIngestionCache, saveIngestionCache } from './cache.js';
import { ingestFeeds } from './feed.js';
import { INGESTION_LEASE_GRACE_MS, acquireIngestionLease, releaseIngestionLease } from './run-lease.js';
import { scrapeTelegraphFromSitemap } from './sitemap.js';
import { saveIngestionRunSummary } from './run-summary.js';
import { notifyIngestionAlert } from './run-alert.js';
import type {
  IngestionOptions,
  IngestionPhasesSummary,
  IngestionRunContext,
  IngestionRunStatus,
  IngestionRunSummary,
} from './types.js';

const DEFAULT_INGESTION_DEADLINE_MS = 45 * 60 * 1000;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function emptyPhases(): IngestionPhasesSummary {
  return {
    feeds: {
      status: 'skipped',
      duration_ms: 0,
      attempted: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      not_modified: 0,
      created: 0,
      updated: 0,
      failed_items: 0,
    },
    repairs: { status: 'skipped', duration_ms: 0, attempted: 0, repaired: 0 },
    images: { status: 'skipped', duration_ms: 0, filled: 0, revalidated: 0, missing_remaining: 0 },
    sitemap: { status: 'skipped', duration_ms: 0, ingested: 0 },
    videos: {
      status: 'skipped',
      duration_ms: 0,
      channels_attempted: 0,
      channels_succeeded: 0,
      channels_failed: 0,
      channels_skipped: 0,
      channels_backed_off: 0,
      ingested: 0,
      updated: 0,
      skipped: 0,
      errors: 0,
    },
  };
}

function buildSummary(
  startedAtMs: number,
  startedAt: string,
  phases: IngestionPhasesSummary,
  deadlineReached: boolean,
  status: IngestionRunStatus,
): IngestionRunSummary {
  return {
    status,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    duration_ms: Math.max(0, Date.now() - startedAtMs),
    deadline_reached: deadlineReached,
    phases,
  };
}

function deriveStatus(
  fatalError: unknown,
  phases: IngestionPhasesSummary,
  deadlineReached: boolean,
): IngestionRunStatus {
  const attemptedSources = phases.feeds.attempted + phases.videos.channels_attempted;
  const succeededSources = phases.feeds.succeeded + phases.videos.channels_succeeded;
  const failedSources = phases.feeds.failed + phases.videos.channels_failed;

  if (fatalError !== undefined || (attemptedSources > 0 && succeededSources === 0 && failedSources > 0)) {
    return 'failed';
  }
  if (
    deadlineReached ||
    failedSources > 0 ||
    phases.feeds.skipped > 0 ||
    // Per-item failures and video database errors are real work that did not
    // land, even when the source itself answered.
    phases.feeds.failed_items > 0 ||
    phases.videos.errors > 0 ||
    phases.feeds.status === 'partial' ||
    phases.repairs.status === 'partial' ||
    phases.videos.status === 'partial'
  ) {
    return 'partial';
  }
  return 'ok';
}

export async function runSierraLeoneIngestion(options: IngestionOptions = {}): Promise<IngestionRunSummary> {
  logger.info('Starting Sierra Leone Ingestion Cycle');

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const configuredDeadlineMs = readPositiveIntEnv('INGESTION_DEADLINE_MS', DEFAULT_INGESTION_DEADLINE_MS);
  const deadlineAt = options.deadlineAt ?? startedAtMs + configuredDeadlineMs;
  const phases = emptyPhases();

  if (Date.now() >= deadlineAt) {
    logger.warn({ deadlineAt }, 'Ingestion deadline already reached; skipping run');
    const skipped = buildSummary(startedAtMs, startedAt, phases, true, 'partial');
    await saveIngestionRunSummary(skipped);
    return skipped;
  }

  // Guard against overlapping cron/manual runs across processes. The lease
  // outlives the run deadline so a crashed run recovers on a later hourly tick.
  const leaseTtlMs = Math.max(deadlineAt - Date.now(), 0) + INGESTION_LEASE_GRACE_MS;
  const lease = await acquireIngestionLease(leaseTtlMs);
  if (!lease) {
    logger.warn('Ingestion already in progress in another process; skipping this run');
    return buildSummary(startedAtMs, startedAt, phases, false, 'skipped');
  }

  try {
    const context: IngestionRunContext = {
      deadlineAt,
      startedAt: Date.now(),
      imageFetches: 0,
      contentRepairs: { deadlineAt, startedAt: Date.now(), repairs: 0 },
    };

    await loadSourceHealth();
    pruneSourceHealth(
      SIERRA_LEONE_SOURCES.map((source) => source.name),
      SIERRA_LEONE_VIDEO_SOURCES.map((source) => source.name),
    );
    const cache = await loadIngestionCache();
    let fatalError: unknown;

    try {
      // Video feeds first: syncing channels is cheap and must not be starved
      // by article feeds, repairs, image sweeps or archive backfill consuming
      // the run deadline.
      let phaseStartedAt = Date.now();
      const videoResult = await runSierraLeoneVideoIngestion(deadlineAt);
      phases.videos = {
        status:
          videoResult.channelsSkipped > 0
            ? 'deadline'
            : videoResult.channelsFailed > 0 || videoResult.channelsBackedOff > 0
              ? 'partial'
              : 'ok',
        duration_ms: Date.now() - phaseStartedAt,
        channels_attempted: videoResult.channelsAttempted,
        channels_succeeded: videoResult.channelsSucceeded,
        channels_failed: videoResult.channelsFailed,
        channels_skipped: videoResult.channelsSkipped,
        channels_backed_off: videoResult.channelsBackedOff,
        ingested: videoResult.totalIngested,
        updated: videoResult.totalUpdated,
        skipped: videoResult.totalSkipped,
        errors: videoResult.totalErrors,
      };

      // One index for the whole run. Items accepted from a source are added after
      // that source is processed, so near-identical headlines in the SAME feed are
      // preserved while the next publisher still loses to the first.
      const recentStories = await prisma.article.findMany({
        where: { createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
        select: { link: true, title: true },
      });
      const dedupeIndex = new DedupeIndex(recentStories);

      // Feed pass.
      phaseStartedAt = Date.now();
      const feedResult = await ingestFeeds(context, dedupeIndex, cache);
      phases.feeds = {
        status: feedResult.deadline_reached
          ? 'deadline'
          : feedResult.failed > 0
            ? 'partial'
            : feedResult.attempted === 0 && feedResult.skipped > 0
              ? 'skipped'
              : 'ok',
        duration_ms: Date.now() - phaseStartedAt,
        attempted: feedResult.attempted,
        succeeded: feedResult.succeeded,
        failed: feedResult.failed,
        skipped: feedResult.skipped,
        not_modified: feedResult.not_modified,
        created: feedResult.created,
        updated: feedResult.updated,
        failed_items: feedResult.failed_items,
      };

      logger.info('Article Ingestion Cycle Complete');

      // Bounded sweep for rows stored without a body that this run's feeds did not see.
      phaseStartedAt = Date.now();
      const repairResult = await repairMissingContent(context.contentRepairs);
      phases.repairs = {
        status: repairResult.deadline_reached
          ? 'deadline'
          : repairResult.attempted === 0
            ? 'skipped'
            : repairResult.repaired < repairResult.attempted
              ? 'partial'
              : 'ok',
        duration_ms: Date.now() - phaseStartedAt,
        attempted: repairResult.attempted,
        repaired: repairResult.repaired,
      };

      // Image sweep.
      phaseStartedAt = Date.now();
      if (options.skipImageBackfill) {
        phases.images = { status: 'skipped', duration_ms: 0, filled: 0, revalidated: 0, missing_remaining: 0 };
      } else {
        const imageResult = await backfillImages(deadlineAt);
        phases.images = imageResult
          ? {
              status: Date.now() >= deadlineAt ? 'deadline' : 'ok',
              duration_ms: Date.now() - phaseStartedAt,
              filled: imageResult.filled,
              revalidated: imageResult.revalidated,
              missing_remaining: imageResult.missing_remaining,
            }
          : {
              status: 'deadline',
              duration_ms: Date.now() - phaseStartedAt,
              filled: 0,
              revalidated: 0,
              missing_remaining: 0,
            };
      }

      // Sitemap fallback: catch articles the RSS feed may have missed.
      phaseStartedAt = Date.now();
      if (Date.now() >= deadlineAt) {
        phases.sitemap = { status: 'deadline', duration_ms: 0, ingested: 0 };
      } else {
        const sitemapIngested = await scrapeTelegraphFromSitemap(deadlineAt, cache, dedupeIndex);
        phases.sitemap = {
          status: Date.now() >= deadlineAt ? 'deadline' : 'ok',
          duration_ms: Date.now() - phaseStartedAt,
          ingested: sitemapIngested,
        };
      }

      try {
        const cleanup = await cleanupOldUsage();
        if (cleanup.deleted > 0) {
          logger.info(cleanup, 'Pruned old API key usage counters');
        }
      } catch (cleanupError) {
        logger.warn({ error: cleanupError }, 'Operational housekeeping failed; continuing');
      }

      logger.info('Full Ingestion Cycle Complete');
    } catch (error) {
      fatalError = error;
      logger.error({ error }, 'Ingestion cycle failed unexpectedly');
    } finally {
      // Persist even when a later phase throws so this run's backoff and cache
      // progress are not lost.
      await saveSourceHealth();
      pruneIngestionCache(cache);
      await saveIngestionCache(cache);
    }

    const deadlineReached =
      Date.now() >= deadlineAt ||
      phases.feeds.status === 'deadline' ||
      phases.repairs.status === 'deadline' ||
      phases.images.status === 'deadline' ||
      phases.sitemap.status === 'deadline' ||
      phases.videos.status === 'deadline';
    const status = deriveStatus(fatalError, phases, deadlineReached);
    const summary = buildSummary(startedAtMs, startedAt, phases, deadlineReached, status);

    await saveIngestionRunSummary(summary);
    logger.info(
      { status: summary.status, duration_ms: summary.duration_ms, deadline_reached: summary.deadline_reached },
      'Ingestion cycle summary recorded',
    );

    if (fatalError !== undefined) {
      // The summary is already persisted; alert before rethrowing so the
      // webhook hears about a fatal run, not only about a returned summary.
      await notifyIngestionAlert(summary);
      throw fatalError;
    }
    return summary;
  } finally {
    await releaseIngestionLease(lease);
  }
}
