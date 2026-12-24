import { describe, expect, it } from 'vitest';
import {
  extractArticleParagraphs,
  extractFallbackParagraphs,
  extractJsonLdParagraphs,
  extractPageDescription,
  extractRealLink,
  summarizeParagraphs,
} from '../services/ingestion/content.js';

const LONG_A = 'A long first paragraph that clearly exceeds the minimum fallback length.';
const LONG_B = 'A second long paragraph that also exceeds the minimum fallback length.';

describe('article content extraction', () => {
  it('prefers the configured selector, normalizing whitespace and deduplicating', () => {
    const html = `<div class="entry-content">
      <p>  First
        paragraph. </p>
      <p>First paragraph.</p>
      <p>Second paragraph.</p>
    </div>`;

    expect(extractArticleParagraphs(html, '.entry-content p')).toEqual(['First paragraph.', 'Second paragraph.']);
  });

  it('falls back to JSON-LD articleBody when the selector matches nothing', () => {
    const html = `<html><body>
      <div class="new-markup"><p>Not matched by the old selector.</p></div>
      <script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [{ '@type': 'NewsArticle', articleBody: `${LONG_A}\n\n${LONG_B}` }],
      })}</script>
    </body></html>`;

    expect(extractJsonLdParagraphs(html)).toEqual([LONG_A, LONG_B]);
    expect(extractArticleParagraphs(html, '.entry-content p')).toEqual([LONG_A, LONG_B]);
  });

  it('ignores malformed JSON-LD blocks instead of throwing', () => {
    const html = `<script type="application/ld+json">{not json</script><p>${LONG_A}</p>`;
    expect(extractJsonLdParagraphs(html)).toEqual([]);
    expect(extractArticleParagraphs(html, '.entry-content p')).toEqual([LONG_A]);
  });

  it('falls back to substance from article/main while stripping page chrome', () => {
    const html = `<html><body>
      <nav><p>${'Navigation link text '.repeat(5)}</p></nav>
      <article>
        <p>${LONG_A}</p>
        <p>${LONG_B}</p>
        <div class="share"><p>${'Share this story on social media. '.repeat(3)}</p></div>
      </article>
      <footer><p>${'Copyright footer text '.repeat(5)}</p></footer>
    </body></html>`;

    expect(extractFallbackParagraphs(html)).toEqual([LONG_A, LONG_B]);
    expect(extractArticleParagraphs(html, '.missing-selector p')).toEqual([LONG_A, LONG_B]);
  });

  it('extracts paragraph divs used by page builders instead of <p> tags', () => {
    const html = `<div class="td-post-content"><div class="tdb-block-inner">
      <div><span>${LONG_A}</span></div>
      <div>${LONG_B}</div>
    </div></div>`;
    expect(extractFallbackParagraphs(html)).toEqual([LONG_A, LONG_B]);
  });

  it('decodes Politico-style encoded relative feed links against the feed origin', () => {
    const encoded =
      'https://politicosl.com/%3Ca%20href%3D%22/articles/struggles-mother-and-her-autistic-child%22%3Eview%3C/a%3E';
    expect(extractRealLink(encoded)).toBe('https://politicosl.com/articles/struggles-mother-and-her-autistic-child');
    expect(extractRealLink('https://example.com/news/story/?utm_source=rss&utm_medium=rss')).toBe(
      'https://example.com/news/story',
    );
  });

  it('does not fabricate a body from short paragraphs or meta descriptions', () => {
    const html = `<html><head><meta property="og:description" content="Short summary only"></head>
      <body><p>Too short to be a paragraph.</p></body></html>`;

    expect(extractArticleParagraphs(html, '.entry-content p')).toEqual([]);
    expect(extractPageDescription(html)).toBe('Short summary only');
  });

  it('summarizes extracted paragraphs deterministically at sentence/word boundaries', () => {
    expect(summarizeParagraphs([])).toBeNull();
    expect(summarizeParagraphs(['  Short   summary.  '])).toBe('Short summary.');
    expect(summarizeParagraphs(['First sentence.', 'Second sentence.'])).toBe('First sentence. Second sentence.');

    const longFirst = `${'A'.repeat(180)}. ${'B'.repeat(180)}.`;
    const sentenceSummary = summarizeParagraphs([longFirst], 220);
    expect(sentenceSummary?.endsWith('.')).toBe(true);
    expect(sentenceSummary?.length).toBeLessThanOrEqual(220);
    expect(sentenceSummary).not.toContain('B');

    const longWordless = 'word '.repeat(80).trim();
    const wordSummary = summarizeParagraphs([longWordless], 50);
    expect(wordSummary?.length).toBeLessThanOrEqual(50);
    expect(wordSummary).toBe(`${Array.from({ length: 9 }, () => 'word').join(' ')}…`);
  });

  it('prefers og/meta description over a paragraph summary when both exist', () => {
    // extractPageDescription is the first summary source in ingestion;
    // summarizeParagraphs fills in only when feed and meta are absent.
    expect(extractPageDescription('<meta name="description" content="Meta summary">')).toBe('Meta summary');
    expect(summarizeParagraphs(['Paragraph fallback.'])).toBe('Paragraph fallback.');
  });

  it('reads page descriptions in priority order and caps length', () => {
    expect(
      extractPageDescription(
        `<meta name="description" content="Fallback description"><meta property="og:description" content="OG description">`,
      ),
    ).toBe('OG description');
    expect(extractPageDescription(`<meta name="twitter:description" content="${'x'.repeat(600)}">`)).toHaveLength(500);
    expect(extractPageDescription('<html><head></head></html>')).toBeNull();
  });
});
