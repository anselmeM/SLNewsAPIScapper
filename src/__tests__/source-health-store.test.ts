import { beforeEach, describe, expect, it, vi } from 'vitest';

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

async function mocks() {
  const { prisma } = await import('../db.js');
  return {
    upsert: prisma.runtimeState.upsert as unknown as Mock,
    findUnique: prisma.runtimeState.findUnique as unknown as Mock,
  };
}

describe('source health persistence', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { __resetSourceHealth } = await import('../services/source-health.js');
    __resetSourceHealth();
    const { findUnique } = await mocks();
    findUnique.mockResolvedValue(null);
  });

  it('saves the current health snapshot under source_health', async () => {
    const { recordSourceFailure } = await import('../services/source-health.js');
    const { saveSourceHealth } = await import('../services/source-health-store.js');
    const { upsert } = await mocks();

    recordSourceFailure('Awoko', new Error('timeout'), 1_000_000);

    await saveSourceHealth(2_000_000);

    expect(upsert).toHaveBeenCalledWith({
      where: { key: 'source_health' },
      create: {
        key: 'source_health',
        value: {
          updated_at: new Date(2_000_000).toISOString(),
          sources: [
            {
              source: 'Awoko',
              kind: 'news',
              failures: 1,
              lastSuccessAt: null,
              lastFailureAt: 1_000_000,
              lastError: 'timeout',
              nextAttemptAt: 1_060_000,
            },
          ],
        },
      },
      update: {
        value: {
          updated_at: new Date(2_000_000).toISOString(),
          sources: [
            {
              source: 'Awoko',
              kind: 'news',
              failures: 1,
              lastSuccessAt: null,
              lastFailureAt: 1_000_000,
              lastError: 'timeout',
              nextAttemptAt: 1_060_000,
            },
          ],
        },
      },
    });
  });

  it('loads persisted health so backoff survives a fresh process', async () => {
    const { findUnique } = await mocks();
    findUnique.mockResolvedValue({
      value: {
        updated_at: new Date(1_000_000).toISOString(),
        sources: [
          {
            source: 'Awoko',
            kind: 'news',
            failures: 2,
            lastSuccessAt: null,
            lastFailureAt: 1_000_000,
            lastError: '503',
            nextAttemptAt: 1_120_000,
          },
        ],
      },
    });
    const { loadSourceHealth } = await import('../services/source-health-store.js');
    const { shouldSkipSource } = await import('../services/source-health.js');

    await loadSourceHealth();

    expect(findUnique).toHaveBeenCalledWith({ where: { key: 'source_health' }, select: { value: true } });
    expect(shouldSkipSource('Awoko', 1_060_000)).toBe(true);
    expect(shouldSkipSource('Awoko', 1_120_001)).toBe(false);
  });

  it('reads the persisted snapshot for the stats route with computed skip flags', async () => {
    const { findUnique } = await mocks();
    findUnique.mockResolvedValue({
      value: {
        updated_at: new Date(1_000_000).toISOString(),
        sources: [
          {
            source: 'AYV News',
            kind: 'video',
            failures: 1,
            lastSuccessAt: null,
            lastFailureAt: 1_000_000,
            lastError: 'feed down',
            nextAttemptAt: 1_060_000,
          },
        ],
      },
    });
    const { getSourceHealthSnapshot } = await import('../services/source-health-store.js');

    await expect(getSourceHealthSnapshot(1_010_000)).resolves.toEqual({
      updated_at: new Date(1_000_000).toISOString(),
      sources: [
        {
          source: 'AYV News',
          kind: 'video',
          failures: 1,
          lastSuccessAt: null,
          lastFailureAt: 1_000_000,
          lastError: 'feed down',
          nextAttemptAt: 1_060_000,
          skip: true,
        },
      ],
    });
  });

  it('falls back to the in-memory snapshot when nothing has been persisted', async () => {
    const { recordSourceSuccess } = await import('../services/source-health.js');
    const { getSourceHealthSnapshot } = await import('../services/source-health-store.js');

    recordSourceSuccess('Politico SL', 1_000_000);

    const snapshot = await getSourceHealthSnapshot(1_000_000);
    expect(snapshot.updated_at).toBe(new Date(1_000_000).toISOString());
    expect(snapshot.sources).toEqual([
      {
        source: 'Politico SL',
        kind: 'news',
        failures: 0,
        lastSuccessAt: 1_000_000,
        lastFailureAt: null,
        lastError: null,
        nextAttemptAt: 0,
        skip: false,
      },
    ]);
  });

  it('never throws when persisting fails', async () => {
    const { upsert } = await mocks();
    upsert.mockRejectedValueOnce(new Error('database down'));
    const { saveSourceHealth } = await import('../services/source-health-store.js');
    const logger = (await import('../logger.js')).default as unknown as { warn: Mock };

    await expect(saveSourceHealth()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      'Failed to persist source health',
    );
  });
});
