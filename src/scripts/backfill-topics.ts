import 'dotenv/config';
import { prisma } from '../db.js';
import { topicsForCategories } from '../config/taxonomy.js';

const dryRun = process.argv.includes('--dry-run');
const BATCH_SIZE = 500;

interface BackfillResult {
  scanned: number;
  updated: number;
  unchanged: number;
}

async function backfillArticles(): Promise<BackfillResult> {
  const totals: BackfillResult = { scanned: 0, updated: 0, unchanged: 0 };
  let cursor = 0;
  while (true) {
    const rows = await prisma.article.findMany({
      where: { id: { gt: cursor } },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      select: { id: true, category: true, topics: true },
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      cursor = row.id;
      totals.scanned += 1;
      const desired = topicsForCategories(row.category);
      if (JSON.stringify(desired) === JSON.stringify(row.topics)) {
        totals.unchanged += 1;
        continue;
      }
      totals.updated += 1;
      if (!dryRun) await prisma.article.update({ where: { id: row.id }, data: { topics: desired } });
    }
  }
  return totals;
}

async function backfillVideos(): Promise<BackfillResult> {
  const totals: BackfillResult = { scanned: 0, updated: 0, unchanged: 0 };
  let cursor = 0;
  while (true) {
    const rows = await prisma.video.findMany({
      where: { id: { gt: cursor } },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      select: { id: true, category: true, topics: true },
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      cursor = row.id;
      totals.scanned += 1;
      const desired = topicsForCategories(row.category);
      if (JSON.stringify(desired) === JSON.stringify(row.topics)) {
        totals.unchanged += 1;
        continue;
      }
      totals.updated += 1;
      if (!dryRun) await prisma.video.update({ where: { id: row.id }, data: { topics: desired } });
    }
  }
  return totals;
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set');
  }
  const articles = await backfillArticles();
  const videos = await backfillVideos();
  const prefix = dryRun ? '[dry-run] ' : '';
  console.log(
    `${prefix}Articles: scanned=${articles.scanned} updated=${articles.updated} unchanged=${articles.unchanged}`,
  );
  console.log(`${prefix}Videos: scanned=${videos.scanned} updated=${videos.updated} unchanged=${videos.unchanged}`);
}

main()
  .catch((error: unknown) => {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
