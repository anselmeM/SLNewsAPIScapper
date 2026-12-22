import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import type { IngestionRunSummary } from '../services/ingestion/types.js';

vi.mock('axios', () => ({ default: { post: vi.fn() } }));
vi.mock('../logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

function summary(overrides: Partial<IngestionRunSummary> = {}): IngestionRunSummary {
  return {
    status: 'ok',
    started_at: new Date(0).toISOString(),
    finished_at: new Date(1_000).toISOString(),
    duration_ms: 1_000,
    deadline_reached: false,
    phases: {} as IngestionRunSummary['phases'],
    ...overrides,
  };
}

describe('ingestion alert webhook', () => {
  beforeEach(() => vi.clearAllMocks());

  it('posts failed and deadline-truncated runs when a webhook is configured', async () => {
    const { notifyIngestionAlert, shouldAlertIngestion } = await import('../services/ingestion/run-alert.js');
    const post = vi.mocked(axios.post);
    post.mockResolvedValue({ status: 204 });

    expect(shouldAlertIngestion(summary())).toBe(false);
    expect(shouldAlertIngestion(summary({ status: 'partial', deadline_reached: true }))).toBe(true);
    expect(shouldAlertIngestion(summary({ status: 'failed' }))).toBe(true);

    const failed = summary({ status: 'failed', duration_ms: 12_345 });
    await notifyIngestionAlert(failed, 'https://hooks.example.test/abc');

    expect(post).toHaveBeenCalledWith(
      'https://hooks.example.test/abc',
      {
        text: 'SLNews ingestion failed in 12345 ms',
        content: 'SLNews ingestion failed in 12345 ms',
        summary: failed,
      },
      { timeout: 5000 },
    );

    await notifyIngestionAlert(
      summary({ status: 'partial', deadline_reached: true }),
      'https://hooks.example.test/abc',
    );
    expect(post).toHaveBeenLastCalledWith(
      'https://hooks.example.test/abc',
      expect.objectContaining({ text: expect.stringContaining('deadline reached') }),
      { timeout: 5000 },
    );
  });

  it('alerts when the video phase fails completely', async () => {
    const { notifyIngestionAlert, shouldAlertIngestion } = await import('../services/ingestion/run-alert.js');
    const post = vi.mocked(axios.post);
    post.mockResolvedValue({ status: 204 });

    const videoFailure = summary({
      status: 'partial',
      phases: {
        videos: { channels_attempted: 8, channels_succeeded: 0 },
      } as unknown as IngestionRunSummary['phases'],
    });
    const videoSuccess = summary({
      status: 'partial',
      phases: {
        videos: { channels_attempted: 8, channels_succeeded: 1 },
      } as unknown as IngestionRunSummary['phases'],
    });

    expect(shouldAlertIngestion(videoFailure)).toBe(true);
    expect(shouldAlertIngestion(videoSuccess)).toBe(false);

    await notifyIngestionAlert(videoFailure, 'https://hooks.example.test/abc');
    expect(post).toHaveBeenCalledWith(
      'https://hooks.example.test/abc',
      expect.objectContaining({
        text: 'SLNews ingestion partial (all video channels failed) in 1000 ms',
      }),
      { timeout: 5000 },
    );
  });

  it('alerts when every processed feed item failed or video writes errored', async () => {
    const { shouldAlertIngestion } = await import('../services/ingestion/run-alert.js');
    const phases = (overrides: Record<string, unknown>) => overrides as unknown as IngestionRunSummary['phases'];

    const allItemsFailed = summary({
      status: 'partial',
      phases: phases({ feeds: { failed_items: 3, created: 0, updated: 0 }, videos: {} }),
    });
    const someLanded = summary({
      status: 'partial',
      phases: phases({ feeds: { failed_items: 1, created: 2, updated: 0 }, videos: {} }),
    });
    const videoDbError = summary({
      status: 'partial',
      phases: phases({
        feeds: { failed_items: 0, created: 0, updated: 0 },
        videos: { channels_attempted: 2, channels_succeeded: 2, errors: 1 },
      }),
    });

    expect(shouldAlertIngestion(allItemsFailed)).toBe(true);
    expect(shouldAlertIngestion(someLanded)).toBe(false);
    expect(shouldAlertIngestion(videoDbError)).toBe(true);
  });

  it('does nothing without a webhook or for clean/partial non-deadline runs', async () => {
    const { notifyIngestionAlert } = await import('../services/ingestion/run-alert.js');
    const post = vi.mocked(axios.post);

    await notifyIngestionAlert(summary({ status: 'failed' }), undefined);
    await notifyIngestionAlert(summary({ status: 'failed' }), '   ');
    await notifyIngestionAlert(summary({ status: 'partial' }), 'https://hooks.example.test/abc');
    await notifyIngestionAlert(summary(), 'https://hooks.example.test/abc');

    expect(post).not.toHaveBeenCalled();
  });

  it('swallows delivery errors so alerting cannot fail the run', async () => {
    const post = vi.mocked(axios.post);
    post.mockRejectedValueOnce(new Error('webhook down'));
    const { notifyIngestionAlert } = await import('../services/ingestion/run-alert.js');
    const logger = (await import('../logger.js')).default as unknown as { warn: ReturnType<typeof vi.fn> };

    await expect(
      notifyIngestionAlert(summary({ status: 'failed' }), 'https://hooks.example.test/abc'),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      'Failed to deliver ingestion alert webhook',
    );
  });
});
