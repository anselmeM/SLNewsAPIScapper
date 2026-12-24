-- Persisted subject tags (teams/leagues) on articles and videos, plus YouTube
-- Shorts detection for video refresh. Additive defaults leave existing rows
-- empty/false until `npm run enrichment:backfill` and the next video sync.
ALTER TABLE "Article" ADD COLUMN "teams" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Video" ADD COLUMN "teams" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Video" ADD COLUMN "isShort" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "Article_teams_idx" ON "Article" USING GIN ("teams");
CREATE INDEX "Video_teams_idx" ON "Video" USING GIN ("teams");
