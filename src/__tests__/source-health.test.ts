import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetSourceHealth,
  exportSourceHealth,
  importSourceHealth,
  normalizeSourceHealthEntries,
  recordSourceFailure,
  recordSourceSuccess,
  shouldSkipSource,
  sourceHealthSnapshot,
} from '../services/source-health.js';

describe('source health backoff', () => {
  beforeEach(() => __resetSourceHealth());

  it('backs off after failures and clears on success', () => {
    const t0 = 1_000_000;
    recordSourceFailure('Awoko', new Error('timeout'), t0);
    expect(shouldSkipSource('Awoko', t0 + 30_000)).toBe(true);
    expect(shouldSkipSource('Awoko', t0 + 61_000)).toBe(false);
    recordSourceSuccess('Awoko');
    expect(shouldSkipSource('Awoko')).toBe(false);
    expect(sourceHealthSnapshot()[0].failures).toBe(0);
  });

  it('caps the backoff at one hour', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 10; i += 1) recordSourceFailure('Awoko', new Error('down'), t0);
    expect(sourceHealthSnapshot(t0)[0].nextAttemptAt - t0).toBe(60 * 60_000);
  });

  it('prunes health entries for sources removed from configuration', async () => {
    const { pruneSourceHealth } = await import('../services/source-health.js');
    recordSourceFailure('News A', new Error('down'), 1_000, 'news');
    recordSourceFailure('Removed News', new Error('down'), 1_000, 'news');
    recordSourceSuccess('Video A', 1_000, 'video');
    recordSourceSuccess('Removed Video', 1_000, 'video');

    expect(pruneSourceHealth(['News A'], ['Video A'])).toBe(2);
    expect(sourceHealthSnapshot().map((entry) => `${entry.kind}:${entry.source}`)).toEqual([
      'news:News A',
      'video:Video A',
    ]);
  });

  it('keeps news feeds and video channels with the same name separate', () => {
    const t0 = 1_000_000;
    recordSourceFailure('AYV News', new Error('feed down'), t0, 'news');
    recordSourceSuccess('AYV News', t0, 'video');

    expect(shouldSkipSource('AYV News', t0 + 1_000, 'news')).toBe(true);
    expect(shouldSkipSource('AYV News', t0 + 1_000, 'video')).toBe(false);
    expect(sourceHealthSnapshot(t0)).toHaveLength(2);
  });

  it('round-trips a snapshot through export/import', () => {
    const t0 = 1_000_000;
    recordSourceFailure('Concord Times', new Error('503'), t0);
    recordSourceSuccess('Politico SL', t0);

    const exported = exportSourceHealth();
    __resetSourceHealth();
    expect(shouldSkipSource('Concord Times', t0 + 1_000)).toBe(false);

    importSourceHealth(exported);
    expect(shouldSkipSource('Concord Times', t0 + 1_000)).toBe(true);
    expect(exportSourceHealth()).toEqual(exported);
  });

  it('drops malformed persisted entries instead of corrupting health state', () => {
    const normalized = normalizeSourceHealthEntries([
      null,
      { source: '', failures: 1 },
      { source: 'Bad Fields', failures: 'many', nextAttemptAt: Infinity, kind: 'video' },
      { source: 'Good', kind: 'news', failures: 2, nextAttemptAt: 123 },
    ]);

    expect(normalized).toEqual([
      {
        source: 'Bad Fields',
        kind: 'video',
        failures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: null,
        nextAttemptAt: 0,
      },
      {
        source: 'Good',
        kind: 'news',
        failures: 2,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: null,
        nextAttemptAt: 123,
      },
    ]);
  });
});
