import axios from 'axios';
import logger from '../../logger.js';
import type { IngestionRunSummary } from './types.js';

/** Alerts fire on hard failures or runs truncated by the deadline. */
export function shouldAlertIngestion(summary: IngestionRunSummary): boolean {
  return summary.status === 'failed' || summary.deadline_reached;
}

/**
 * Best-effort operator webhook (Slack/Discord-compatible JSON). Never throws:
 * an alerting outage must not change the scrape exit status or hide the log.
 */
export async function notifyIngestionAlert(
  summary: IngestionRunSummary,
  webhookUrl: string | undefined = process.env.ALERT_WEBHOOK_URL,
): Promise<void> {
  const url = webhookUrl?.trim();
  if (!url || !shouldAlertIngestion(summary)) return;

  const message =
    `SLNews ingestion ${summary.status}` +
    (summary.deadline_reached ? ' (deadline reached)' : '') +
    ` in ${summary.duration_ms} ms`;
  try {
    await axios.post(url, { text: message, content: message, summary }, { timeout: 5000 });
  } catch (error) {
    logger.warn({ error }, 'Failed to deliver ingestion alert webhook');
  }
}
