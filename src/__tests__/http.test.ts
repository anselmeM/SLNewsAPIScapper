import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import logger from '../logger.js';
import { UnsafeFetchUrlError } from '../utils/safe-url.js';
import {
  sleep,
  fetchWithRetry,
  parseRetryAfterMs,
  computeRetryDelayMs,
  RETRY_DELAY_MS,
  MAX_RETRY_AFTER_MS,
  MAX_BACKOFF_MS,
  responseHeader,
  paceRequest,
  resetRequestPacer,
} from '../utils/http.js';

vi.mock('axios');
vi.mock('../logger.js', () => ({
  default: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  },
}));

describe('http utilities', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.mocked(axios.get).mockReset();
    resetRequestPacer();
  });

  describe('paceRequest', () => {
    it('spaces requests to the same host while leaving other hosts independent', async () => {
      const waits: number[] = [];
      const sleepFn = async (ms: number): Promise<void> => {
        waits.push(ms);
      };

      await paceRequest('https://a.example/first', { delayMs: 1000, now: 0, sleepFn });
      await paceRequest('https://a.example/second', { delayMs: 1000, now: 100, sleepFn });
      expect(waits).toEqual([900]);

      await paceRequest('https://b.example/first', { delayMs: 1000, now: 100, sleepFn });
      expect(waits).toEqual([900]);

      await paceRequest('https://a.example/third', { delayMs: 1000, now: 2000, sleepFn });
      expect(waits).toEqual([900]);
    });

    it('does no waiting when the delay is zero or disabled', async () => {
      const waits: number[] = [];
      const sleepFn = async (ms: number): Promise<void> => {
        waits.push(ms);
      };

      await paceRequest('https://a.example/first', { delayMs: 0, now: 0, sleepFn });
      await paceRequest('https://a.example/second', { delayMs: 0, now: 0, sleepFn });

      expect(waits).toEqual([]);
    });
  });

  describe('sleep', () => {
    it('resolves immediately in test environment', async () => {
      const start = Date.now();
      await sleep(1000);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
    });
  });

  describe('parseRetryAfterMs', () => {
    const now = Date.UTC(2026, 9, 21, 12, 0, 0);

    it('parses delta-seconds', () => {
      expect(parseRetryAfterMs('5', now)).toBe(5000);
    });

    it('caps delta-seconds at MAX_RETRY_AFTER_MS', () => {
      expect(parseRetryAfterMs('3600', now)).toBe(MAX_RETRY_AFTER_MS);
    });

    it('parses an HTTP-date relative to now', () => {
      const delay = parseRetryAfterMs(new Date(now + 12_000).toUTCString(), now);
      expect(delay).toBeGreaterThanOrEqual(11_000);
      expect(delay).toBeLessThanOrEqual(12_000);
    });

    it('caps an HTTP-date at MAX_RETRY_AFTER_MS', () => {
      expect(parseRetryAfterMs(new Date(now + 3_600_000).toUTCString(), now)).toBe(MAX_RETRY_AFTER_MS);
    });

    it('returns 0 for missing, invalid, zero or already-expired values', () => {
      expect(parseRetryAfterMs(undefined, now)).toBe(0);
      expect(parseRetryAfterMs(null, now)).toBe(0);
      expect(parseRetryAfterMs('', now)).toBe(0);
      expect(parseRetryAfterMs('0', now)).toBe(0);
      expect(parseRetryAfterMs('soon', now)).toBe(0);
      expect(parseRetryAfterMs(new Date(now - 1000).toUTCString(), now)).toBe(0);
    });

    it('accepts an array header value', () => {
      expect(parseRetryAfterMs(['7'], now)).toBe(7000);
    });
  });

  describe('responseHeader', () => {
    it('reads headers from plain objects case-insensitively and from axios get()', () => {
      expect(responseHeader({ ETag: '"v1"' }, 'etag')).toBe('"v1"');
      expect(
        responseHeader(
          { get: (name: string) => (name.toLowerCase() === 'last-modified' ? ' yesterday ' : null) },
          'last-modified',
        ),
      ).toBe('yesterday');
      expect(responseHeader({ 'retry-after': ['5'] }, 'retry-after')).toBe('5');
      expect(responseHeader({ etag: '   ' }, 'etag')).toBeNull();
      expect(responseHeader(null, 'etag')).toBeNull();
      expect(responseHeader({}, 'etag')).toBeNull();
    });
  });

  describe('computeRetryDelayMs', () => {
    it('uses exponential backoff with zero injected jitter', () => {
      expect(computeRetryDelayMs(1, undefined, () => 0)).toBe(RETRY_DELAY_MS);
      expect(computeRetryDelayMs(2, undefined, () => 0)).toBe(RETRY_DELAY_MS * 2);
      expect(computeRetryDelayMs(3, undefined, () => 0)).toBe(RETRY_DELAY_MS * 4);
    });

    it('adds bounded jitter', () => {
      expect(computeRetryDelayMs(2, undefined, () => 1)).toBe(RETRY_DELAY_MS * 2 * 1.25);

      const defaultDelay = computeRetryDelayMs(2);
      expect(defaultDelay).toBeGreaterThanOrEqual(RETRY_DELAY_MS * 2);
      expect(defaultDelay).toBeLessThanOrEqual(RETRY_DELAY_MS * 2 * 1.25);

      // Backoff is clamped so a large retry count cannot sleep for minutes.
      expect(computeRetryDelayMs(20, undefined, () => 1)).toBeLessThanOrEqual(MAX_BACKOFF_MS * 1.25);
    });

    it('honours a server Retry-After value and clamps it', () => {
      expect(computeRetryDelayMs(1, 7000, () => 0)).toBe(7000);
      expect(computeRetryDelayMs(1, 3_600_000, () => 0)).toBe(MAX_RETRY_AFTER_MS);
    });
  });

  describe('fetchWithRetry', () => {
    it('returns response on successful GET', async () => {
      const mockResponse = { data: 'ok', status: 200 };
      vi.mocked(axios.get).mockResolvedValueOnce(mockResponse as never);

      const res = await fetchWithRetry('https://example.com');
      expect(res).toBe(mockResponse);
      expect(axios.get).toHaveBeenCalledTimes(1);
    });

    it('retries on 500 server error and succeeds', async () => {
      const serverError = { response: { status: 500 } };
      const successResponse = { data: 'recovered', status: 200 };
      vi.mocked(axios.get)
        .mockRejectedValueOnce(serverError)
        .mockResolvedValueOnce(successResponse as never);

      const res = await fetchWithRetry('https://example.com', {}, 3);
      expect(res).toBe(successResponse);
      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it('accepts 304 only when conditional GET is explicitly enabled', async () => {
      const notModified = { data: '', status: 304, headers: {} };
      vi.mocked(axios.get).mockResolvedValue({ ...notModified } as never);

      const res = await fetchWithRetry('https://example.com/feed', {}, { acceptNotModified: true });
      expect(res).toMatchObject({ status: 304 });

      const config = vi.mocked(axios.get).mock.calls[0][1] as { validateStatus?: (status: number) => boolean };
      expect(config.validateStatus?.(304)).toBe(true);

      await fetchWithRetry('https://example.com/feed');
      const defaultConfig = vi.mocked(axios.get).mock.calls[1][1] as { validateStatus?: (status: number) => boolean };
      expect(defaultConfig.validateStatus?.(304)).toBe(false);
    });

    it('does not retry on 404 client error', async () => {
      const notFoundError = { response: { status: 404 } };
      vi.mocked(axios.get).mockRejectedValueOnce(notFoundError);

      await expect(fetchWithRetry('https://example.com', {}, 3)).rejects.toEqual(notFoundError);
      expect(axios.get).toHaveBeenCalledTimes(1);
    });

    it('throws last error when all retries are exhausted', async () => {
      const networkError = new Error('Connection refused');
      vi.mocked(axios.get).mockRejectedValue(networkError);

      await expect(fetchWithRetry('https://example.com', {}, 2)).rejects.toThrow('Connection refused');
      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it('honours Retry-After on 429 instead of exponential backoff', async () => {
      const rateLimited = { response: { status: 429, headers: { 'retry-after': '2' } } };
      vi.mocked(axios.get)
        .mockRejectedValueOnce(rateLimited)
        .mockResolvedValueOnce({ data: 'ok', status: 200 } as never);

      const res = await fetchWithRetry('https://example.com', {}, 3);

      expect(res).toMatchObject({ data: 'ok' });
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.objectContaining({ retryAfterMs: 2000, delayMs: 2000 }),
        'HTTP request failed; retrying',
      );
    });

    it('honours an HTTP-date Retry-After on 503', async () => {
      const now = Date.now();
      const serviceUnavailable = {
        response: { status: 503, headers: { 'retry-after': new Date(now + 5000).toUTCString() } },
      };
      vi.mocked(axios.get)
        .mockRejectedValueOnce(serviceUnavailable)
        .mockResolvedValueOnce({ data: 'ok', status: 200 } as never);

      await fetchWithRetry('https://example.com', {}, 3);

      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.objectContaining({ retryAfterMs: expect.any(Number) }),
        'HTTP request failed; retrying',
      );
    });

    it('does not start an attempt when the deadline has already passed', async () => {
      await expect(fetchWithRetry('https://example.com', {}, { deadlineMs: Date.now() - 1000 })).rejects.toMatchObject({
        code: 'DEADLINE_EXCEEDED',
      });
      expect(axios.get).not.toHaveBeenCalled();
    });

    it('caps each attempt timeout to the remaining deadline', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      vi.mocked(axios.get).mockResolvedValueOnce({ data: 'ok', status: 200 } as never);

      await fetchWithRetry('https://example.com', { timeout: 8000 }, { deadlineMs: 1_002_000 });

      expect(axios.get).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 2000 }));
    });

    it('keeps the configured timeout when it is below the remaining deadline', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      vi.mocked(axios.get).mockResolvedValueOnce({ data: 'ok', status: 200 } as never);

      await fetchWithRetry('https://example.com', { timeout: 500 }, { deadlineMs: 1_010_000 });

      expect(axios.get).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 500 }));
    });

    it('stops retrying instead of sleeping past the deadline', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const networkError = new Error('Connection refused');
      vi.mocked(axios.get).mockRejectedValue(networkError);

      await expect(
        fetchWithRetry('https://example.com', { timeout: 5000 }, { retries: 5, deadlineMs: 1_000_500 }),
      ).rejects.toThrow('Connection refused');

      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(axios.get).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 500 }));
    });

    it('disables ambient proxy configuration so the DNS pin cannot be bypassed', async () => {
      const previous = process.env.HTTP_PROXY;
      process.env.HTTP_PROXY = 'http://proxy.internal:8080';
      try {
        vi.mocked(axios.get).mockResolvedValueOnce({ data: 'ok', status: 200 } as never);
        await fetchWithRetry('https://example.com');
      } finally {
        if (previous === undefined) delete process.env.HTTP_PROXY;
        else process.env.HTTP_PROXY = previous;
      }

      expect(axios.get).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ proxy: false }));
    });

    it('overrides a caller-supplied proxy', async () => {
      vi.mocked(axios.get).mockResolvedValueOnce({ data: 'ok', status: 200 } as never);

      await fetchWithRetry('https://example.com', { proxy: { host: 'proxy.example', port: 8080 } });

      expect(axios.get).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ proxy: false }));
    });

    it('follows redirects manually and validates every hop', async () => {
      vi.mocked(axios.get)
        .mockResolvedValueOnce({ status: 302, headers: { location: 'https://cdn.example/final' }, data: '' } as never)
        .mockResolvedValueOnce({ status: 200, headers: {}, data: 'ok' } as never);

      const res = await fetchWithRetry('https://example.com/start');

      expect(res.data).toBe('ok');
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(axios.get).toHaveBeenNthCalledWith(
        2,
        'https://cdn.example/final',
        expect.objectContaining({ maxRedirects: 0, proxy: false }),
      );
    });

    it('does not follow a redirect to a private address', async () => {
      vi.mocked(axios.get).mockResolvedValueOnce({
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
        data: '',
      } as never);

      await expect(fetchWithRetry('https://example.com/start')).rejects.toBeInstanceOf(UnsafeFetchUrlError);
      expect(axios.get).toHaveBeenCalledTimes(1);
    });
  });
});
