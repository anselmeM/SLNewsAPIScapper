import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db.js', () => ({
  prisma: { $queryRawUnsafe: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

type Mock = ReturnType<typeof vi.fn>;

async function queryMock(): Promise<Mock> {
  const { prisma } = await import('../db.js');
  return prisma.$queryRawUnsafe as unknown as Mock;
}

describe('ingestion lease', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    (await queryMock()).mockReset().mockResolvedValue([]);
  });

  it('acquires when the conditional upsert returns a row', async () => {
    const query = await queryMock();
    query.mockResolvedValueOnce([{ key: 'ingestion_lease' }]);
    const { acquireIngestionLease, INGESTION_LEASE_KEY } = await import('../services/ingestion/run-lease.js');

    const lease = await acquireIngestionLease(60_000, 1_000);

    expect(lease).not.toBeNull();
    expect(lease?.owner).toMatch(/^[0-9a-f-]{36}$/);
    expect(lease?.acquired_at).toBe(new Date(1_000).toISOString());
    expect(lease?.expires_at).toBe(61_000);

    const [sql, key, payload, now] = query.mock.calls[0];
    expect(String(sql)).toContain('ON CONFLICT ("key") DO UPDATE');
    expect(String(sql)).toContain(`"value"->>'expires_at'`);
    expect(key).toBe(INGESTION_LEASE_KEY);
    expect(now).toBe(1_000);
    expect(JSON.parse(String(payload))).toEqual(lease);
  });

  it('returns null when an unexpired lease already exists', async () => {
    const query = await queryMock();
    query.mockResolvedValueOnce([]);
    const { acquireIngestionLease } = await import('../services/ingestion/run-lease.js');

    await expect(acquireIngestionLease(60_000, 1_000)).resolves.toBeNull();
  });

  it('clamps a non-positive TTL to one millisecond', async () => {
    const query = await queryMock();
    query.mockResolvedValueOnce([{ key: 'ingestion_lease' }]);
    const { acquireIngestionLease } = await import('../services/ingestion/run-lease.js');

    const lease = await acquireIngestionLease(0, 1_000);
    expect(lease?.expires_at).toBe(1_001);
  });

  it('releases only the lease owned by this run', async () => {
    const query = await queryMock();
    const { releaseIngestionLease } = await import('../services/ingestion/run-lease.js');
    const lease = { owner: 'owner-1', acquired_at: new Date(1_000).toISOString(), expires_at: 2_000 };

    await releaseIngestionLease(lease);

    const [sql, key, owner] = query.mock.calls[0];
    expect(String(sql)).toContain('DELETE FROM "runtime_state"');
    expect(String(sql)).toContain(`"value"->>'owner' = $2`);
    expect(key).toBe('ingestion_lease');
    expect(owner).toBe('owner-1');
  });

  it('logs and swallows release failures so the lease expires naturally', async () => {
    const query = await queryMock();
    query.mockRejectedValueOnce(new Error('database down'));
    const { releaseIngestionLease } = await import('../services/ingestion/run-lease.js');
    const logger = (await import('../logger.js')).default as unknown as { warn: Mock };

    await expect(
      releaseIngestionLease({ owner: 'owner-1', acquired_at: '', expires_at: 2_000 }),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      'Failed to release ingestion lease; it will expire on its own',
    );
  });
});
