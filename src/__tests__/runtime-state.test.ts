import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db.js', () => ({
  prisma: {
    runtimeState: {
      upsert: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));

describe('runtime state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('upserts snapshots through the Prisma model with normalized JSON', async () => {
    const { prisma } = await import('../db.js');
    const { putRuntimeState } = await import('../services/runtime-state.js');
    const upsert = prisma.runtimeState.upsert as unknown as ReturnType<typeof vi.fn>;

    await putRuntimeState('image_backfill', { filled: 1, extra: undefined });
    await putRuntimeState('image_backfill', { filled: 2 });

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenNthCalledWith(1, {
      where: { key: 'image_backfill' },
      create: { key: 'image_backfill', value: { filled: 1 } },
      update: { value: { filled: 1 } },
    });
    expect(upsert).toHaveBeenNthCalledWith(2, {
      where: { key: 'image_backfill' },
      create: { key: 'image_backfill', value: { filled: 2 } },
      update: { value: { filled: 2 } },
    });
  });

  it('rejects values that cannot be represented as JSON', async () => {
    const { prisma } = await import('../db.js');
    const { putRuntimeState } = await import('../services/runtime-state.js');
    const upsert = prisma.runtimeState.upsert as unknown as ReturnType<typeof vi.fn>;

    await expect(putRuntimeState('bad', undefined)).rejects.toThrow('JSON-serializable');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('reads a snapshot and tolerates a missing key or database errors', async () => {
    const { prisma } = await import('../db.js');
    const { getRuntimeState } = await import('../services/runtime-state.js');
    const findUnique = prisma.runtimeState.findUnique as unknown as ReturnType<typeof vi.fn>;

    findUnique.mockResolvedValueOnce({ value: { filled: 3 } });
    await expect(getRuntimeState('image_backfill')).resolves.toEqual({ filled: 3 });
    expect(findUnique).toHaveBeenCalledWith({ where: { key: 'image_backfill' }, select: { value: true } });

    findUnique.mockResolvedValueOnce(null);
    await expect(getRuntimeState('missing')).resolves.toBeNull();

    findUnique.mockRejectedValueOnce(new Error('down'));
    await expect(getRuntimeState('image_backfill')).resolves.toBeNull();
  });
});
