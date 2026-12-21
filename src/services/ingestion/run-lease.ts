import { randomUUID } from 'node:crypto';
import { prisma } from '../../db.js';
import logger from '../../logger.js';

export const INGESTION_LEASE_KEY = 'ingestion_lease';

/** Grace beyond the run deadline before a crashed run's lease may be stolen. */
export const INGESTION_LEASE_GRACE_MS = 10 * 60 * 1000;

export interface IngestionLease {
  owner: string;
  acquired_at: string;
  expires_at: number;
}

/**
 * Cross-process ingestion lease stored in `runtime_state`.
 *
 * The cron worker and a manual `scrape` invocation are separate Node
 * processes, so an in-memory flag cannot stop them from overlapping. The
 * conditional upsert atomically takes the lease only when no unexpired lease
 * exists; a crashed process's lease expires after the run deadline plus grace.
 */
export async function acquireIngestionLease(ttlMs: number, now = Date.now()): Promise<IngestionLease | null> {
  const owner = randomUUID();
  const lease: IngestionLease = {
    owner,
    acquired_at: new Date(now).toISOString(),
    expires_at: now + Math.max(1, Math.floor(ttlMs)),
  };
  const rows = await prisma.$queryRawUnsafe<Array<{ key: string }>>(
    `INSERT INTO "runtime_state" ("key", "value", "updated_at")
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT ("key") DO UPDATE
     SET "value" = EXCLUDED."value", "updated_at" = now()
     WHERE COALESCE(("runtime_state"."value"->>'expires_at')::bigint, 0) <= $3
     RETURNING "key"`,
    INGESTION_LEASE_KEY,
    JSON.stringify(lease),
    now,
  );
  return rows.length > 0 ? lease : null;
}

/** Releases the lease only if this owner still holds it; failures expire naturally. */
export async function releaseIngestionLease(lease: IngestionLease): Promise<void> {
  try {
    await prisma.$queryRawUnsafe(
      `DELETE FROM "runtime_state" WHERE "key" = $1 AND "value"->>'owner' = $2`,
      INGESTION_LEASE_KEY,
      lease.owner,
    );
  } catch (error) {
    logger.warn({ error }, 'Failed to release ingestion lease; it will expire on its own');
  }
}
