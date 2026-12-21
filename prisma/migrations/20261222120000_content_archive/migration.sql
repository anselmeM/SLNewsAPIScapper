-- Operator takedown / soft archive. Additive nullable columns: existing rows
-- remain active (archivedAt IS NULL); archived rows stay in the table so IDs,
-- dedupe memory and sitemap known-links survive while APIs hide them.
ALTER TABLE "Article" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "Article" ADD COLUMN "archiveReason" TEXT;
ALTER TABLE "Video" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "Video" ADD COLUMN "archiveReason" TEXT;

CREATE INDEX "Article_archivedAt_idx" ON "Article"("archivedAt");
CREATE INDEX "Video_archivedAt_idx" ON "Video"("archivedAt");
