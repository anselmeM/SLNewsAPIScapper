import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db.js', () => ({
  prisma: {
    article: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      findMany: vi.fn(),
    },
    video: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      findMany: vi.fn(),
    },
  },
}));

type Mock = ReturnType<typeof vi.fn>;

async function dbMocks() {
  const { prisma } = await import('../db.js');
  return {
    articleFindUnique: prisma.article.findUnique as unknown as Mock,
    articleUpdate: prisma.article.update as unknown as Mock,
    articleFindMany: prisma.article.findMany as unknown as Mock,
    videoFindUnique: prisma.video.findUnique as unknown as Mock,
    videoUpdate: prisma.video.update as unknown as Mock,
    videoFindMany: prisma.video.findMany as unknown as Mock,
  };
}

describe('content archive service', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const m = await dbMocks();
    for (const fn of Object.values(m)) fn.mockReset();
    m.articleUpdate.mockResolvedValue({});
    m.videoUpdate.mockResolvedValue({});
  });

  it('archives an active article, normalizing the reason and honoring dry-run', async () => {
    const m = await dbMocks();
    const { archiveContent } = await import('../services/content-archive.js');
    const now = new Date('2026-12-22T10:00:00.000Z');
    m.articleFindUnique.mockResolvedValue({
      id: 7,
      title: 'Takedown story',
      archivedAt: null,
      archiveReason: null,
    });

    const dry = await archiveContent('article', 7, '  copyright request  ', { dryRun: true, now });
    expect(dry).toEqual({
      kind: 'article',
      id: 7,
      title: 'Takedown story',
      dryRun: true,
      changed: true,
      archivedAt: now.toISOString(),
      archiveReason: 'copyright request',
    });
    expect(m.articleUpdate).not.toHaveBeenCalled();

    const actual = await archiveContent('article', 7, ' copyright request ', { now });
    expect(actual.changed).toBe(true);
    expect(m.articleUpdate).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { archivedAt: now, archiveReason: 'copyright request' },
    });
    expect(m.videoUpdate).not.toHaveBeenCalled();
  });

  it('is idempotent for already archived rows and archives videos with their own model', async () => {
    const m = await dbMocks();
    const { archiveContent } = await import('../services/content-archive.js');
    const existingAt = new Date('2026-12-01T00:00:00.000Z');

    m.articleFindUnique.mockResolvedValue({
      id: 1,
      title: 'Already gone',
      archivedAt: existingAt,
      archiveReason: 'old reason',
    });
    const unchanged = await archiveContent('article', 1, 'new reason');
    expect(unchanged).toMatchObject({
      changed: false,
      archivedAt: existingAt.toISOString(),
      archiveReason: 'old reason',
      dryRun: false,
    });
    expect(m.articleUpdate).not.toHaveBeenCalled();

    m.videoFindUnique.mockResolvedValue({
      id: 9,
      title: 'Video',
      archivedAt: null,
      archiveReason: null,
    });
    const now = new Date('2026-12-22T11:00:00.000Z');
    await archiveContent('video', 9, 'correction', { now });
    expect(m.videoUpdate).toHaveBeenCalledWith({
      where: { id: 9 },
      data: { archivedAt: now, archiveReason: 'correction' },
    });
  });

  it('restores archived rows and treats active rows as unchanged', async () => {
    const m = await dbMocks();
    const { restoreContent } = await import('../services/content-archive.js');

    m.articleFindUnique.mockResolvedValue({
      id: 3,
      title: 'Archived',
      archivedAt: new Date('2026-12-22T00:00:00.000Z'),
      archiveReason: 'reason',
    });
    const restored = await restoreContent('article', 3);
    expect(restored).toMatchObject({ changed: true, archivedAt: null, archiveReason: null });
    expect(m.articleUpdate).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { archivedAt: null, archiveReason: null },
    });

    m.articleUpdate.mockClear();
    m.articleFindUnique.mockResolvedValue({
      id: 3,
      title: 'Active',
      archivedAt: null,
      archiveReason: null,
    });
    const noop = await restoreContent('article', 3);
    expect(noop.changed).toBe(false);
    expect(m.articleUpdate).not.toHaveBeenCalled();
  });

  it('rejects invalid ids, empty reasons, missing rows and invalid list limits', async () => {
    const m = await dbMocks();
    const { ContentAdminError, archiveContent, listArchivedContent, restoreContent } =
      await import('../services/content-archive.js');

    await expect(archiveContent('article', 0, 'reason')).rejects.toBeInstanceOf(ContentAdminError);
    await expect(archiveContent('article', 1, '   ')).rejects.toThrow('non-empty --reason');
    m.articleFindUnique.mockResolvedValue(null);
    await expect(archiveContent('article', 1, 'reason')).rejects.toThrow('article #1 not found');
    await expect(restoreContent('video', 2)).rejects.toThrow('video #2 not found');
    await expect(listArchivedContent('article', 0)).rejects.toThrow('limit must be a positive integer');
  });

  it('lists archived articles and videos together, newest first, filtered by kind', async () => {
    const m = await dbMocks();
    const { listArchivedContent } = await import('../services/content-archive.js');
    m.articleFindMany.mockResolvedValue([
      {
        id: 11,
        title: 'Article A',
        source: 'Politico SL',
        link: 'https://example.test/a',
        pubDate: new Date('2026-12-20T00:00:00.000Z'),
        archivedAt: new Date('2026-12-22T09:00:00.000Z'),
        archiveReason: 'reason A',
      },
    ]);
    m.videoFindMany.mockResolvedValue([
      {
        id: 22,
        title: 'Video B',
        channelTitle: 'AYV News',
        url: 'https://www.youtube.com/watch?v=vid',
        publishedAt: new Date('2026-12-21T00:00:00.000Z'),
        archivedAt: new Date('2026-12-22T10:00:00.000Z'),
        archiveReason: 'reason B',
      },
    ]);

    const all = await listArchivedContent(undefined, 10);
    expect(all.map((row) => `${row.kind}#${row.id}`)).toEqual(['video#22', 'article#11']);
    expect(all[0]).toMatchObject({
      kind: 'video',
      source: 'AYV News',
      archivedAt: '2026-12-22T10:00:00.000Z',
      archiveReason: 'reason B',
    });

    const onlyArticles = await listArchivedContent('article', 10);
    expect(onlyArticles).toHaveLength(1);
    expect(onlyArticles[0]).toMatchObject({ kind: 'article', id: 11, source: 'Politico SL' });
  });
});
