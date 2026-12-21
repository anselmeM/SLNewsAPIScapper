import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';

/**
 * Tiny key/value store shared by the cron worker and the web service.
 *
 * The hourly ingestion runs in its own Render process, so in-memory counters
 * would never reach `/api/stats` (served by the web service). This table backs
 * small JSON snapshots keyed by name. The table is owned by the Prisma schema
 * and migration `20261221120000_runtime_state` (idempotent for databases that
 * previously created it lazily through raw SQL).
 */
function toJsonValue(value: unknown): Prisma.InputJsonValue {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError('Runtime state value must be JSON-serializable');
  }
  return JSON.parse(serialized) as Prisma.InputJsonValue;
}

export async function putRuntimeState(key: string, value: unknown): Promise<void> {
  const jsonValue = toJsonValue(value);
  await prisma.runtimeState.upsert({
    where: { key },
    create: { key, value: jsonValue },
    update: { value: jsonValue },
  });
}

export async function getRuntimeState<T>(key: string): Promise<T | null> {
  try {
    const row = await prisma.runtimeState.findUnique({
      where: { key },
      select: { value: true },
    });
    return (row?.value ?? null) as T | null;
  } catch {
    return null;
  }
}
