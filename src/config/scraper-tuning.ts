export const DEFAULT_SCRAPER_REQUEST_DELAY_MS = 1000;
export const DEFAULT_SCRAPER_CONCURRENCY = 2;

/**
 * Minimum spacing between request starts to the same host, in milliseconds.
 * 0 disables pacing. Invalid values fall back to the default (boot warns).
 */
export function scraperRequestDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SCRAPER_REQUEST_DELAY_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SCRAPER_REQUEST_DELAY_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : DEFAULT_SCRAPER_REQUEST_DELAY_MS;
}

/** Bounded per-source concurrency for article pages and video channels. */
export function scraperConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SCRAPER_CONCURRENCY;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SCRAPER_CONCURRENCY;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_SCRAPER_CONCURRENCY;
}
