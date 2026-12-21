import { prisma } from '../db.js';

export const DEFAULT_API_KEY_USAGE_RETENTION_DAYS = 365;

/** Days of per-key daily usage counters to retain; 0 disables cleanup. */
export function apiKeyUsageRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.API_KEY_USAGE_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_API_KEY_USAGE_RETENTION_DAYS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_API_KEY_USAGE_RETENTION_DAYS;
}

/** UTC day boundary before which usage rows are eligible for deletion. */
export function usageRetentionCutoff(now: Date = new Date(), days: number = apiKeyUsageRetentionDays()): Date | null {
  if (days === 0) return null;
  const cutoff = new Date(now.getTime());
  cutoff.setUTCHours(0, 0, 0, 0);
  cutoff.setUTCDate(cutoff.getUTCDate() - days);
  return cutoff;
}

/**
 * Housekeeping only: deletes old `ApiKeyUsage` daily counters. Never touches
 * Article/Video rows — content retention is archive-first with manual soft
 * takedown (see docs/RETENTION.md).
 */
export async function cleanupOldUsage(now: Date = new Date()): Promise<{ deleted: number; cutoff: string | null }> {
  const cutoff = usageRetentionCutoff(now);
  if (!cutoff) return { deleted: 0, cutoff: null };
  const result = await prisma.apiKeyUsage.deleteMany({ where: { day: { lt: cutoff } } });
  return { deleted: result.count, cutoff: cutoff.toISOString().slice(0, 10) };
}
