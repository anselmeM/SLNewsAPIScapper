import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngestionRunSummary } from '../services/ingestion/types.js';

vi.mock('../db.js', () => ({
  prisma: {
    runtimeState: {
      upsert: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock('../logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

type Mock = ReturnType<typeof vi.fn>;

const SUMMARY: IngestionRunSummary = {
  status: 'ok',
  started_at: new Date(1_000_000).toISOString(),
  finished_at: new Date(2_000_000).toISOString(),
  duration_ms: 1_000_000,
  deadline_reached: false,
  phases: {
    feeds: {
      status: 'ok',
      duration_ms: 1,
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
      not_modified: 0,
      created: 1,
      updated: 0,
      failed_items: 0,
    },
    repairs: { status: 'skipped', duration_ms: 0, attempted: 0, repaired: 0 },
    images: { status: 'skipped', duration_ms: 0, filled: 0, revalidated: 0, missing_remaining: 0 },
    sitemap: { status: 'ok', duration_ms: 0, ingested: 0 },
    videos: {
      status: 'ok',
      duration_ms: 0,
      channels_attempted: 1,
      channels_succeeded: 1,
      channels_failed: 0,
      channels_skipped: 0,
      channels_backed_off: 0,
      ingested: 0,
      updated: 0,
      skipped: 0,
      errors: 0,
    },
  },
};

async function mocks() {
  const { prisma } = await import('../db.js');
  return {
    upsert: prisma.runtimeState.upsert as unknown as Mock,
    findUnique: prisma.runtimeState.findUnique as unknown as Mock,
  };
}

describe('ingestion run summary store', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { findUnique } = await mocks();
    findUnique.mockResolvedValue(null);
  });

  it('persists the summary under ingestion_last_run', async () => {
    const { upsert } = await mocks();
    const { saveIngestionRunSummary, INGESTION_LAST_RUN_KEY } = await import('../services/ingestion/run-summary.js');

    await saveIngestionRunSummary(SUMMARY);

    expect(upsert).toHaveBeenCalledWith({
      where: { key: INGESTION_LAST_RUN_KEY },
      create: { key: INGESTION_LAST_RUN_KEY, value: SUMMARY },
      update: { value: SUMMARY },
    });
  });

  it('reads the persisted summary', async () => {
    const { findUnique } = await mocks();
    findUnique.mockResolvedValue({ value: SUMMARY });
    const { getIngestionRunSummary } = await import('../services/ingestion/run-summary.js');

    await expect(getIngestionRunSummary()).resolves.toEqual(SUMMARY);
    expect(findUnique).toHaveBeenCalledWith({ where: { key: 'ingestion_last_run' }, select: { value: true } });
  });

  it('never throws when persisting fails', async () => {
    const { upsert } = await mocks();
    upsert.mockRejectedValueOnce(new Error('database down'));
    const { saveIngestionRunSummary } = await import('../services/ingestion/run-summary.js');
    const logger = (await import('../logger.js')).default as unknown as { warn: Mock };

    await expect(saveIngestionRunSummary(SUMMARY)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      'Failed to persist ingestion run summary',
    );
  });
});
