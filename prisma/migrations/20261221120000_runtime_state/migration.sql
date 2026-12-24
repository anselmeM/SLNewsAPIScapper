-- Cross-process runtime snapshots (image backfill, source health, run summaries).
--
-- Existing deployments already created this table lazily with raw SQL from the
-- application, so the table is created idempotently: fresh databases get it from
-- this migration, while existing ones keep their stored snapshots.
CREATE TABLE IF NOT EXISTS "runtime_state" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "runtime_state_pkey" PRIMARY KEY ("key")
);
