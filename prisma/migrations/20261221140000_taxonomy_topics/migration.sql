-- Canonical topic tags derived from publisher categories/channel defaults.
-- Additive: raw `category` stays intact for the existing API contract, and
-- existing rows start with an empty topic list until `npm run topics:backfill`
-- runs (new ingestion populates topics immediately).
ALTER TABLE "Article" ADD COLUMN "topics" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Video" ADD COLUMN "topics" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE INDEX "Article_topics_idx" ON "Article" USING GIN ("topics");
CREATE INDEX "Video_topics_idx" ON "Video" USING GIN ("topics");
