import logger from '../logger.js';
import { getRuntimeState, putRuntimeState } from './runtime-state.js';
import {
  exportSourceHealth,
  importSourceHealth,
  normalizeSourceHealthEntries,
  sourceHealthSnapshot,
  type SourceHealthEntry,
} from './source-health.js';

export const SOURCE_HEALTH_KEY = 'source_health';

export interface PersistedSourceHealth {
  updated_at?: unknown;
  sources?: unknown;
}

export interface SourceHealthSnapshotResponse {
  updated_at: string;
  sources: Array<SourceHealthEntry & { skip: boolean }>;
}

/**
 * Loads the last persisted source-health snapshot before a run so backoff and
 * failure counts survive the hourly cron's fresh process.
 */
export async function loadSourceHealth(): Promise<void> {
  const persisted = await getRuntimeState<PersistedSourceHealth>(SOURCE_HEALTH_KEY);
  importSourceHealth(persisted?.sources ?? []);
}

/** Persists the current in-memory snapshot; a failed write never fails the run. */
export async function saveSourceHealth(now = Date.now()): Promise<void> {
  try {
    await putRuntimeState(SOURCE_HEALTH_KEY, {
      updated_at: new Date(now).toISOString(),
      sources: exportSourceHealth(),
    });
  } catch (error) {
    logger.warn({ error }, 'Failed to persist source health');
  }
}

/**
 * Read-side snapshot for `/api/stats/sources`: prefers the persisted snapshot
 * written by the worker, falling back to this process's in-memory map when no
 * snapshot exists (e.g. combined `dev:all` before the first persisted run).
 */
export async function getSourceHealthSnapshot(now = Date.now()): Promise<SourceHealthSnapshotResponse> {
  const persisted = await getRuntimeState<PersistedSourceHealth>(SOURCE_HEALTH_KEY);
  if (persisted && Array.isArray(persisted.sources)) {
    const sources = normalizeSourceHealthEntries(persisted.sources).map((entry) => ({
      ...entry,
      skip: now < entry.nextAttemptAt,
    }));
    return {
      updated_at: typeof persisted.updated_at === 'string' ? persisted.updated_at : new Date(now).toISOString(),
      sources,
    };
  }
  return {
    updated_at: new Date(now).toISOString(),
    sources: sourceHealthSnapshot(now),
  };
}
