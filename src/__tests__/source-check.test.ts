import { describe, expect, it } from 'vitest';
import { checkConfiguredSources, type SourceTextFetcher } from '../services/source-check.js';

const NEWS_SOURCE = {
  name: 'Test News',
  feedUrl: 'https://news.test/feed',
  contentSelector: '.entry-content p',
};
const VIDEO_SOURCE = { name: 'Test Video', channelId: 'UC_TEST_CHANNEL', category: ['National', 'News'] };
const SITEMAP_SOURCE = {
  name: 'Test Sitemap',
  baseUrl: 'https://news.test/wp-sitemap-posts-post-',
  contentSelector: '.entry-content p',
};

function rssXml(items: Array<{ link: string; title: string; date?: string }>): string {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Test</title>${items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.link}</link>${
          item.date ? `<pubDate>${item.date}</pubDate>` : ''
        }</item>`,
    )
    .join('')}</channel></rss>`;
}

const ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
  <title>Test Channel</title>
  <yt:channelId>UC_TEST_CHANNEL</yt:channelId>
  <entry>
    <yt:videoId>videoCheck01</yt:videoId>
    <title>Checked Video</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=videoCheck01"/>
    <published>2026-09-01T10:00:00+00:00</published>
    <media:group><media:description>Summary</media:description></media:group>
  </entry>
</feed>`;

const EMPTY_ATOM = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Empty</title></feed>`;
const SITEMAP_XML = `<urlset><url><loc>https://news.test/a</loc><lastmod>2026-09-01T10:00:00Z</lastmod></url></urlset>`;

function fetcherFrom(map: Record<string, string | Error>): SourceTextFetcher {
  return async (url) => {
    const entry = map[url];
    if (entry instanceof Error) throw entry;
    if (entry === undefined) throw new Error(`Unexpected URL: ${url}`);
    return { status: 200, data: entry };
  };
}

function clock() {
  let time = 1_000;
  return () => {
    time += 25;
    return time;
  };
}

describe('source contract checker', () => {
  it('passes a news feed whose sample article matches the configured selector', async () => {
    const results = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [],
      sitemapSources: [],
      now: clock(),
      fetcher: fetcherFrom({
        [NEWS_SOURCE.feedUrl]: rssXml([
          { title: 'First', link: 'https://news.test/first', date: 'Tue, 01 Sep 2026 10:00:00 GMT' },
          { title: 'Second', link: 'https://news.test/second', date: 'Wed, 02 Sep 2026 10:00:00 GMT' },
        ]),
        'https://news.test/first': '<div class="entry-content"><p>Body paragraph.</p></div>',
      }),
    });

    expect(results).toEqual([
      {
        kind: 'news',
        name: 'Test News',
        url: NEWS_SOURCE.feedUrl,
        ok: true,
        duration_ms: 25,
        status: 200,
        item_count: 2,
        latest_published_at: '2026-09-02T10:00:00.000Z',
        selector_ok: true,
      },
    ]);
  });

  it('fails when the selector misses or the sample article cannot be fetched', async () => {
    const miss = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [],
      sitemapSources: [],
      fetcher: fetcherFrom({
        [NEWS_SOURCE.feedUrl]: rssXml([{ title: 'First', link: 'https://news.test/first' }]),
        'https://news.test/first': '<body><p>Changed markup.</p></body>',
      }),
    });
    expect(miss[0]).toMatchObject({
      ok: false,
      selector_ok: false,
      error: expect.stringContaining('matched no paragraphs'),
    });

    const sampleDown = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [],
      sitemapSources: [],
      fetcher: fetcherFrom({
        [NEWS_SOURCE.feedUrl]: rssXml([{ title: 'First', link: 'https://news.test/first' }]),
        'https://news.test/first': new Error('timeout'),
      }),
    });
    expect(sampleDown[0]).toMatchObject({
      ok: false,
      selector_ok: false,
      error: expect.stringContaining('sample article fetch failed'),
    });
  });

  it('flags empty feeds, feed errors and skipped sample checks', async () => {
    const empty = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [],
      sitemapSources: [],
      fetcher: fetcherFrom({ [NEWS_SOURCE.feedUrl]: rssXml([]) }),
    });
    expect(empty[0]).toMatchObject({ ok: false, item_count: 0, error: 'feed returned no items' });

    const down = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [],
      sitemapSources: [],
      fetcher: fetcherFrom({ [NEWS_SOURCE.feedUrl]: new Error('network down') }),
    });
    expect(down[0]).toMatchObject({ ok: false, error: 'network down' });
    expect(down[0].selector_ok).toBeUndefined();

    const noSample = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [],
      sitemapSources: [],
      checkSample: false,
      fetcher: fetcherFrom({
        [NEWS_SOURCE.feedUrl]: rssXml([{ title: 'First', link: 'https://news.test/first' }]),
      }),
    });
    expect(noSample[0]).toMatchObject({ ok: true, selector_ok: null, item_count: 1 });
  });

  it('checks video channels and sitemap pages, combining all source kinds', async () => {
    const videoUrl = 'https://www.youtube.com/feeds/videos.xml?channel_id=UC_TEST_CHANNEL';
    const sitemapUrl = 'https://news.test/wp-sitemap-posts-post-1.xml';
    const results = await checkConfiguredSources({
      newsSources: [NEWS_SOURCE],
      videoSources: [VIDEO_SOURCE],
      sitemapSources: [SITEMAP_SOURCE],
      fetcher: fetcherFrom({
        [NEWS_SOURCE.feedUrl]: rssXml([{ title: 'First', link: 'https://news.test/first' }]),
        'https://news.test/first': '<div class="entry-content"><p>Body paragraph.</p></div>',
        [videoUrl]: ATOM_XML,
        [sitemapUrl]: SITEMAP_XML,
      }),
    });

    expect(results.map((result) => result.kind)).toEqual(['news', 'video', 'sitemap']);
    expect(results[1]).toMatchObject({
      kind: 'video',
      name: 'Test Video',
      url: videoUrl,
      ok: true,
      item_count: 1,
      latest_published_at: '2026-09-01T10:00:00.000Z',
    });
    expect(results[2]).toMatchObject({
      kind: 'sitemap',
      name: 'Test Sitemap',
      url: sitemapUrl,
      ok: true,
      item_count: 1,
      latest_published_at: '2026-09-01T10:00:00.000Z',
    });

    const emptyFeed = await checkConfiguredSources({
      newsSources: [],
      videoSources: [VIDEO_SOURCE],
      sitemapSources: [SITEMAP_SOURCE],
      fetcher: fetcherFrom({
        [videoUrl]: EMPTY_ATOM,
        [sitemapUrl]: '<urlset></urlset>',
      }),
    });
    expect(emptyFeed[0]).toMatchObject({ ok: false, error: 'video feed returned no entries' });
    expect(emptyFeed[1]).toMatchObject({ ok: false, error: 'sitemap page returned no entries' });
  });
});
