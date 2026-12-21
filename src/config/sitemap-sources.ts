export interface SitemapSourceConfig {
  /** Stored as `Article.source` and used as the persisted cursor key. */
  name: string;
  /** Numbered WordPress sitemap prefix; page N is `${baseUrl}${N}.xml`. */
  baseUrl: string;
  /** Selector for article body elements on the publisher page. */
  contentSelector: string;
}

export const SITEMAP_MAX_PAGES = 20;

/**
 * Outlets with a numbered WordPress post sitemap. The Telegraph RSS feed only
 * exposes ~10 recent items, so its sitemap is the archive backfill source.
 */
export const SIERRA_LEONE_SITEMAP_SOURCES: SitemapSourceConfig[] = [
  {
    name: 'The Sierra Leone Telegraph',
    baseUrl: 'https://www.thesierraleonetelegraph.com/wp-sitemap-posts-post-',
    contentSelector: '.entry-content p, .entry-content h2',
  },
];
