import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db.js', () => ({
  prisma: {
    apiKeyUsage: { deleteMany: vi.fn() },
  },
}));

type Mock = ReturnType<typeof vi.fn>;

async function deleteMock(): Promise<Mock> {
  const { prisma } = await import('../db.js');
  return prisma.apiKeyUsage.deleteMany as unknown as Mock;
}

describe('operational housekeeping', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    (await deleteMock()).mockReset().mockResolvedValue({ count: 3 });
  });

  it('defaults to 365 days and deletes usage rows before the UTC cutoff', async () => {
    const { apiKeyUsageRetentionDays, cleanupOldUsage, usageRetentionCutoff } =
      await import('../services/housekeeping.js');
    const deleteMany = await deleteMock();

    expect(apiKeyUsageRetentionDays({})).toBe(365);
    expect(usageRetentionCutoff(new Date('2026-12-22T18:30:00.000Z'))).toEqual(new Date('2025-12-22T00:00:00.000Z'));

    const result = await cleanupOldUsage(new Date('2026-12-22T18:30:00.000Z'));

    expect(result).toEqual({ deleted: 3, cutoff: '2025-12-22' });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { day: { lt: new Date('2025-12-22T00:00:00.000Z') } },
    });
  });

  it('honours a custom retention window and falls back for invalid values', async () => {
    const { apiKeyUsageRetentionDays, cleanupOldUsage } = await import('../services/housekeeping.js');
    const deleteMany = await deleteMock();

    expect(apiKeyUsageRetentionDays({ API_KEY_USAGE_RETENTION_DAYS: '30' })).toBe(30);
    expect(apiKeyUsageRetentionDays({ API_KEY_USAGE_RETENTION_DAYS: '-1' })).toBe(365);
    expect(apiKeyUsageRetentionDays({ API_KEY_USAGE_RETENTION_DAYS: '1.5' })).toBe(365);
    expect(apiKeyUsageRetentionDays({ API_KEY_USAGE_RETENTION_DAYS: 'abc' })).toBe(365);

    const original = process.env.API_KEY_USAGE_RETENTION_DAYS;
    process.env.API_KEY_USAGE_RETENTION_DAYS = '30';
    try {
      const result = await cleanupOldUsage(new Date('2026-12-22T18:30:00.000Z'));
      expect(result.cutoff).toBe('2026-11-22');
      expect(deleteMany).toHaveBeenCalledWith({
        where: { day: { lt: new Date('2026-11-22T00:00:00.000Z') } },
      });
    } finally {
      if (original === undefined) delete process.env.API_KEY_USAGE_RETENTION_DAYS;
      else process.env.API_KEY_USAGE_RETENTION_DAYS = original;
    }
  });

  it('treats 0 as disabled and does not touch the database', async () => {
    const { apiKeyUsageRetentionDays, cleanupOldUsage } = await import('../services/housekeeping.js');
    const deleteMany = await deleteMock();
    const original = process.env.API_KEY_USAGE_RETENTION_DAYS;
    process.env.API_KEY_USAGE_RETENTION_DAYS = '0';
    try {
      expect(apiKeyUsageRetentionDays()).toBe(0);
      await expect(cleanupOldUsage()).resolves.toEqual({ deleted: 0, cutoff: null });
      expect(deleteMany).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.API_KEY_USAGE_RETENTION_DAYS;
      else process.env.API_KEY_USAGE_RETENTION_DAYS = original;
    }
  });
});
