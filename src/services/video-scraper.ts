import { prisma } from '../db.js';
import { SIERRA_LEONE_VIDEO_SOURCES, VideoSourceConfig, getYouTubeFeedUrl } from '../config/video-sources.js';
import { fetchWithRetry, USER_AGENT } from '../utils/http.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { scraperConcurrency } from '../config/scraper-tuning.js';
import { recordSourceFailure, recordSourceSuccess, shouldSkipSource } from './source-health.js';
import { parseYouTubeAtomFeed } from './youtube-feed.js';
import { topicsForCategories } from '../config/taxonomy.js';
import { tagsForText } from './team-tags.js';
import logger from '../logger.js';

export { parseYouTubeAtomFeed, type ParsedVideo } from './youtube-feed.js';

interface ExistingVideoRow {
  videoId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  channelId: string;
  channelTitle: string;
  category: string[];
  topics: string[];
  teams: string[];
  isShort: boolean;
  archivedAt: Date | null;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export async function syncYouTubeChannel(
  source: VideoSourceConfig,
  deadlineAt?: number,
): Promise<{
  ingested: number;
  updated: number;
  skipped: number;
  errors: number;
  feedOk: boolean;
}> {
  let ingested = 0;
  let updated = 0;
  let skipped = 0;
  let errors = 0;
  let feedOk = false;

  const feedUrl = getYouTubeFeedUrl(source.channelId);
  logger.info({ channel: source.name, feedUrl }, 'Syncing YouTube channel feed');

  try {
    const { data } = await fetchWithRetry(
      feedUrl,
      { timeout: 10000, headers: { 'User-Agent': USER_AGENT } },
      deadlineAt === undefined ? {} : { deadlineMs: deadlineAt },
    );

    const videos = parseYouTubeAtomFeed(String(data), source.category);
    feedOk = true;
    recordSourceSuccess(source.name, Date.now(), 'video');
    logger.info({ channel: source.name, count: videos.length }, 'Found videos in YouTube feed');

    // One batched lookup for the whole channel instead of a findUnique per video.
    const existingByVideoId = new Map<string, ExistingVideoRow>();
    if (videos.length > 0) {
      const existingVideos = await prisma.video.findMany({
        where: { videoId: { in: videos.map((v) => v.videoId) } },
        select: {
          videoId: true,
          title: true,
          description: true,
          thumbnailUrl: true,
          channelId: true,
          channelTitle: true,
          category: true,
          topics: true,
          teams: true,
          isShort: true,
          archivedAt: true,
        },
      });
      for (const video of existingVideos) existingByVideoId.set(video.videoId, video as ExistingVideoRow);
    }

    for (const v of videos) {
      try {
        const existing = existingByVideoId.get(v.videoId);
        if (existing) {
          if (existing.archivedAt) {
            skipped++;
            continue;
          }
          const description = v.description ?? existing.description;
          const thumbnailUrl = v.thumbnailUrl ?? existing.thumbnailUrl;
          const channelId = v.channelId || existing.channelId;
          const channelTitle = v.channelTitle || existing.channelTitle;
          const category = v.category.length > 0 ? v.category : existing.category;
          const topics = topicsForCategories(category);
          const teams = tagsForText(v.title, description);
          const updateData: Record<string, unknown> = {};

          if (v.title !== existing.title) updateData.title = v.title;
          if (description !== existing.description) updateData.description = description;
          if (thumbnailUrl !== existing.thumbnailUrl) updateData.thumbnailUrl = thumbnailUrl;
          if (channelId !== existing.channelId) updateData.channelId = channelId;
          if (channelTitle !== existing.channelTitle) updateData.channelTitle = channelTitle;
          if (!arraysEqual(category, existing.category)) updateData.category = category;
          if (!arraysEqual(topics, existing.topics ?? [])) updateData.topics = topics;
          if (!arraysEqual(teams, existing.teams ?? [])) updateData.teams = teams;
          if (v.isShort !== existing.isShort) updateData.isShort = v.isShort;

          if (Object.keys(updateData).length > 0) {
            await prisma.video.update({ where: { videoId: v.videoId }, data: updateData });
            updated++;
            logger.info({ videoId: v.videoId, fields: Object.keys(updateData) }, 'Updated existing video metadata');
          } else {
            skipped++;
          }
          continue;
        }

        // Only new videos reach this upsert, so the update branch stays empty:
        // if an overlapping run created the row first, this is a no-op.
        await prisma.video.upsert({
          where: { videoId: v.videoId },
          update: {},
          create: {
            videoId: v.videoId,
            title: v.title,
            url: v.url,
            description: v.description,
            thumbnailUrl: v.thumbnailUrl,
            channelId: v.channelId || source.channelId,
            channelTitle: v.channelTitle || source.name,
            publishedAt: v.publishedAt,
            publishedAtSource: v.publishedAtSource,
            publishedAtRaw: v.publishedAtRaw,
            category: v.category,
            topics: topicsForCategories(v.category),
            teams: tagsForText(v.title, v.description),
            isShort: v.isShort,
          },
        });

        existingByVideoId.set(v.videoId, {
          videoId: v.videoId,
          title: v.title,
          description: v.description,
          thumbnailUrl: v.thumbnailUrl,
          channelId: v.channelId || source.channelId,
          channelTitle: v.channelTitle || source.name,
          category: v.category,
          topics: topicsForCategories(v.category),
          teams: tagsForText(v.title, v.description),
          isShort: v.isShort,
          archivedAt: null,
        });
        ingested++;
      } catch (upsertError) {
        errors++;
        logger.warn({ videoId: v.videoId, error: upsertError }, 'Failed to upsert video');
      }
    }
  } catch (feedError) {
    errors++;
    recordSourceFailure(source.name, feedError, Date.now(), 'video');
    logger.error({ channel: source.name, error: feedError }, 'Failed to fetch YouTube feed');
  }

  return { ingested, updated, skipped, errors, feedOk };
}

export async function runSierraLeoneVideoIngestion(deadlineAt?: number): Promise<{
  totalIngested: number;
  totalUpdated: number;
  totalSkipped: number;
  totalErrors: number;
  channelsAttempted: number;
  channelsSucceeded: number;
  channelsFailed: number;
  channelsSkipped: number;
  channelsBackedOff: number;
}> {
  logger.info('Starting Sierra Leone Video Ingestion Cycle');

  let totalIngested = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;
  let channelsAttempted = 0;
  let channelsSucceeded = 0;
  let channelsFailed = 0;
  let channelsSkipped = 0;
  let channelsBackedOff = 0;

  const channelResults = await mapWithConcurrency(SIERRA_LEONE_VIDEO_SOURCES, scraperConcurrency(), async (source) => {
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      logger.warn(
        { channel: source.name, deadlineAt },
        'Ingestion deadline reached; skipping remaining video channels',
      );
      return {
        source,
        skippedByDeadline: true,
        skippedByBackoff: false,
        ingested: 0,
        updated: 0,
        skipped: 0,
        errors: 0,
        feedOk: false,
      };
    }
    if (shouldSkipSource(source.name, Date.now(), 'video')) {
      logger.info({ channel: source.name }, 'Skipping video channel during backoff');
      return {
        source,
        skippedByDeadline: false,
        skippedByBackoff: true,
        ingested: 0,
        updated: 0,
        skipped: 0,
        errors: 0,
        feedOk: false,
      };
    }
    const result = await syncYouTubeChannel(source, deadlineAt);
    return { source, skippedByDeadline: false, skippedByBackoff: false, ...result };
  });

  for (const result of channelResults) {
    if (result.skippedByDeadline) {
      channelsSkipped += 1;
      continue;
    }
    if (result.skippedByBackoff) {
      channelsBackedOff += 1;
      continue;
    }
    channelsAttempted += 1;
    if (result.feedOk) channelsSucceeded += 1;
    else channelsFailed += 1;
    totalIngested += result.ingested;
    totalUpdated += result.updated;
    totalSkipped += result.skipped;
    totalErrors += result.errors;
  }

  logger.info(
    { totalIngested, totalUpdated, totalSkipped, totalErrors },
    'Sierra Leone Video Ingestion Cycle Complete',
  );

  return {
    totalIngested,
    totalUpdated,
    totalSkipped,
    totalErrors,
    channelsAttempted,
    channelsSucceeded,
    channelsFailed,
    channelsSkipped,
    channelsBackedOff,
  };
}
