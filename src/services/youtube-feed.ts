import * as cheerio from 'cheerio';
import { normalizeArticleUrl } from '../utils/url.js';
import { toWatchUrl } from '../utils/videoUrl.js';
import { parsePublishedDate, PubDateSource } from '../utils/dates.js';

export interface ParsedVideo {
  videoId: string;
  title: string;
  url: string;
  description: string | null;
  thumbnailUrl: string | null;
  channelId: string;
  channelTitle: string;
  publishedAt: Date;
  publishedAtSource: PubDateSource;
  publishedAtRaw: string | null;
  category: string[];
  isShort: boolean;
}

export function parseYouTubeAtomFeed(
  xml: string,
  defaultCategory: string[] = [],
  now: Date = new Date(),
): ParsedVideo[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const feedChannelTitle = $('feed > title').text().trim() || $('author > name').first().text().trim();
  const feedChannelId = $('yt\\:channelId').first().text().trim() || '';

  const videos: ParsedVideo[] = [];

  $('entry').each((_, el) => {
    const entry = $(el);
    const videoId =
      entry.find('yt\\:videoId').text().trim() ||
      entry
        .find('id')
        .text()
        .replace(/^yt:video:/, '')
        .trim();

    if (!videoId) return;

    const title = entry.find('title').text().trim() || 'Untitled Video';
    const linkHref = entry.find('link[rel="alternate"]').attr('href') || `https://www.youtube.com/watch?v=${videoId}`;
    const publishedText = entry.find('published').text().trim() || entry.find('updated').text().trim();
    const published = parsePublishedDate(publishedText, now);
    const channelTitle = entry.find('author > name').text().trim() || feedChannelTitle || 'YouTube Channel';
    const channelId = entry.find('yt\\:channelId').text().trim() || feedChannelId;

    const mediaGroup = entry.find('media\\:group');
    const description = mediaGroup.find('media\\:description').text().trim() || null;
    const thumbnail =
      mediaGroup.find('media\\:thumbnail').attr('url') || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    videos.push({
      videoId,
      title: title.slice(0, 500),
      url: toWatchUrl(normalizeArticleUrl(linkHref), videoId),
      description: description ? description.slice(0, 2000) : null,
      thumbnailUrl: thumbnail,
      channelId,
      channelTitle: channelTitle.slice(0, 200),
      publishedAt: published.date,
      publishedAtSource: published.source,
      publishedAtRaw: published.raw,
      category: defaultCategory,
      isShort: linkHref.includes('/shorts/'),
    });
  });

  return videos;
}
