import logger from '../../logger.js';
import { getRuntimeState, putRuntimeState } from '../runtime-state.js';
import type { IngestionRunSummary } from './types.js';

export const INGESTION_LAST_RUN_KEY = 'ingestion_last_run';

/** Persists a run summary; a failed write never masks or fails the ingestion run. */
export async function saveIngestionRunSummary(summary: IngestionRunSummary): Promise<void> {
  try {
    await putRuntimeState(INGESTION_LAST_RUN_KEY, summary);
  } catch (error) {
    logger.warn({ error }, 'Failed to persist ingestion run summary');
  }
}

export async function getIngestionRunSummary(): Promise<IngestionRunSummary | null> {
  return getRuntimeState<IngestionRunSummary>(INGESTION_LAST_RUN_KEY);
}
