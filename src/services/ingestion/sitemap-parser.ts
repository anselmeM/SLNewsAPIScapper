import * as cheerio from 'cheerio';

export interface SitemapEntry {
  loc: string;
  lastmod: number | null;
}

export function parseSitemapEntries(xml: string): SitemapEntry[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const entries: SitemapEntry[] = [];
  $('url').each((_, el) => {
    const loc = $(el).find('loc').text().trim();
    if (!loc) return;
    const rawLastmod = $(el).find('lastmod').text().trim();
    const parsed = rawLastmod ? Date.parse(rawLastmod) : NaN;
    entries.push({ loc, lastmod: Number.isNaN(parsed) ? null : parsed });
  });
  return entries;
}

export function parseSitemapUrls(xml: string): string[] {
  return parseSitemapEntries(xml).map((entry) => entry.loc);
}
