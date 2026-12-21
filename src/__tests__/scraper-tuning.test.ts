import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCRAPER_CONCURRENCY,
  DEFAULT_SCRAPER_REQUEST_DELAY_MS,
  scraperConcurrency,
  scraperRequestDelayMs,
} from '../config/scraper-tuning.js';
import { mapWithConcurrency } from '../utils/concurrency.js';

describe('scraper tuning configuration', () => {
  it('falls back to defaults when unset or invalid', () => {
    expect(scraperRequestDelayMs({})).toBe(DEFAULT_SCRAPER_REQUEST_DELAY_MS);
    expect(scraperConcurrency({})).toBe(DEFAULT_SCRAPER_CONCURRENCY);
    expect(scraperRequestDelayMs({ SCRAPER_REQUEST_DELAY_MS: 'fast' })).toBe(DEFAULT_SCRAPER_REQUEST_DELAY_MS);
    expect(scraperRequestDelayMs({ SCRAPER_REQUEST_DELAY_MS: '-1' })).toBe(DEFAULT_SCRAPER_REQUEST_DELAY_MS);
    expect(scraperConcurrency({ SCRAPER_CONCURRENCY: '0' })).toBe(DEFAULT_SCRAPER_CONCURRENCY);
    expect(scraperConcurrency({ SCRAPER_CONCURRENCY: '2.5' })).toBe(DEFAULT_SCRAPER_CONCURRENCY);
  });

  it('accepts valid overrides including zero delay', () => {
    expect(scraperRequestDelayMs({ SCRAPER_REQUEST_DELAY_MS: '0' })).toBe(0);
    expect(scraperRequestDelayMs({ SCRAPER_REQUEST_DELAY_MS: '250' })).toBe(250);
    expect(scraperConcurrency({ SCRAPER_CONCURRENCY: '4' })).toBe(4);
  });
});

describe('mapWithConcurrency', () => {
  it('returns an empty array without calling the worker', async () => {
    let calls = 0;
    await expect(
      mapWithConcurrency([], 2, async () => {
        calls += 1;
        return 1;
      }),
    ).resolves.toEqual([]);
    expect(calls).toBe(0);
  });

  it('preserves input order while bounding in-flight work', async () => {
    let active = 0;
    let maxActive = 0;
    const result = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (value) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return value * 2;
    });

    expect(result).toEqual([2, 4, 6, 8, 10]);
    expect(maxActive).toBe(2);
  });

  it('clamps a non-positive or oversized limit safely', async () => {
    await expect(mapWithConcurrency([1, 2], 0, async (value) => value)).resolves.toEqual([1, 2]);
    await expect(mapWithConcurrency([1, 2], 99, async (value) => value)).resolves.toEqual([1, 2]);
  });

  it('propagates worker rejections', async () => {
    await expect(
      mapWithConcurrency([1, 2], 2, async (value) => {
        if (value === 2) throw new Error('boom');
        return value;
      }),
    ).rejects.toThrow('boom');
  });
});
