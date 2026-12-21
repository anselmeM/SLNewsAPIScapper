import { prisma } from '../db.js';

export type ArchivableKind = 'article' | 'video';

export interface ContentMutationOptions {
  dryRun?: boolean;
  now?: Date;
}

export interface ContentMutationResult {
  kind: ArchivableKind;
  id: number;
  title: string;
  dryRun: boolean;
  changed: boolean;
  archivedAt: string | null;
  archiveReason: string | null;
}

export interface ArchivedContentRow {
  kind: ArchivableKind;
  id: number;
  title: string;
  source: string;
  url: string;
  publishedAt: string;
  archivedAt: string;
  archiveReason: string | null;
}

export class ContentAdminError extends Error {}

const MAX_REASON_LENGTH = 500;
const MAX_LIST_LIMIT = 200;

function validateId(id: number): void {
  if (!Number.isInteger(id) || id < 1) {
    throw new ContentAdminError(`id must be a positive integer (got ${String(id)})`);
  }
}

function normalizeReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new ContentAdminError('a non-empty --reason is required');
  return trimmed.slice(0, MAX_REASON_LENGTH);
}

async function findRow(kind: ArchivableKind, id: number) {
  if (kind === 'article') {
    return prisma.article.findUnique({
      where: { id },
      select: { id: true, title: true, archivedAt: true, archiveReason: true },
    });
  }
  return prisma.video.findUnique({
    where: { id },
    select: { id: true, title: true, archivedAt: true, archiveReason: true },
  });
}

/** Soft-archives a row: hidden from APIs, retained for dedupe/IDs. */
export async function archiveContent(
  kind: ArchivableKind,
  id: number,
  reason: string,
  options: ContentMutationOptions = {},
): Promise<ContentMutationResult> {
  validateId(id);
  const cleanReason = normalizeReason(reason);
  const dryRun = options.dryRun === true;
  const now = options.now ?? new Date();
  const row = await findRow(kind, id);
  if (!row) throw new ContentAdminError(`${kind} #${id} not found`);

  if (row.archivedAt) {
    return {
      kind,
      id,
      title: row.title,
      dryRun,
      changed: false,
      archivedAt: row.archivedAt.toISOString(),
      archiveReason: row.archiveReason,
    };
  }

  if (!dryRun) {
    if (kind === 'article') {
      await prisma.article.update({
        where: { id },
        data: { archivedAt: now, archiveReason: cleanReason },
      });
    } else {
      await prisma.video.update({
        where: { id },
        data: { archivedAt: now, archiveReason: cleanReason },
      });
    }
  }

  return {
    kind,
    id,
    title: row.title,
    dryRun,
    changed: true,
    archivedAt: now.toISOString(),
    archiveReason: cleanReason,
  };
}

/** Restores a previously archived row to active visibility. */
export async function restoreContent(
  kind: ArchivableKind,
  id: number,
  options: ContentMutationOptions = {},
): Promise<ContentMutationResult> {
  validateId(id);
  const dryRun = options.dryRun === true;
  const row = await findRow(kind, id);
  if (!row) throw new ContentAdminError(`${kind} #${id} not found`);

  if (!row.archivedAt) {
    return {
      kind,
      id,
      title: row.title,
      dryRun,
      changed: false,
      archivedAt: null,
      archiveReason: null,
    };
  }

  if (!dryRun) {
    if (kind === 'article') {
      await prisma.article.update({
        where: { id },
        data: { archivedAt: null, archiveReason: null },
      });
    } else {
      await prisma.video.update({
        where: { id },
        data: { archivedAt: null, archiveReason: null },
      });
    }
  }

  return {
    kind,
    id,
    title: row.title,
    dryRun,
    changed: true,
    archivedAt: null,
    archiveReason: null,
  };
}

function normalizeListLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ContentAdminError('limit must be a positive integer');
  }
  return Math.min(limit, MAX_LIST_LIMIT);
}

/** Lists archived rows newest-first; both kinds when `kind` is omitted. */
export async function listArchivedContent(kind?: ArchivableKind, limit = 50): Promise<ArchivedContentRow[]> {
  const take = normalizeListLimit(limit);
  const rows: ArchivedContentRow[] = [];

  if (kind === undefined || kind === 'article') {
    const articles = await prisma.article.findMany({
      where: { archivedAt: { not: null } },
      orderBy: { archivedAt: 'desc' },
      take,
      select: {
        id: true,
        title: true,
        source: true,
        link: true,
        pubDate: true,
        archivedAt: true,
        archiveReason: true,
      },
    });
    for (const article of articles) {
      if (!article.archivedAt) continue;
      rows.push({
        kind: 'article',
        id: article.id,
        title: article.title,
        source: article.source,
        url: article.link,
        publishedAt: article.pubDate.toISOString(),
        archivedAt: article.archivedAt.toISOString(),
        archiveReason: article.archiveReason,
      });
    }
  }

  if (kind === undefined || kind === 'video') {
    const videos = await prisma.video.findMany({
      where: { archivedAt: { not: null } },
      orderBy: { archivedAt: 'desc' },
      take,
      select: {
        id: true,
        title: true,
        channelTitle: true,
        url: true,
        publishedAt: true,
        archivedAt: true,
        archiveReason: true,
      },
    });
    for (const video of videos) {
      if (!video.archivedAt) continue;
      rows.push({
        kind: 'video',
        id: video.id,
        title: video.title,
        source: video.channelTitle,
        url: video.url,
        publishedAt: video.publishedAt.toISOString(),
        archivedAt: video.archivedAt.toISOString(),
        archiveReason: video.archiveReason,
      });
    }
  }

  return rows.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt)).slice(0, take);
}
