import { describe, expect, it } from 'vitest';
import { TOPICS, isTopic, topicsForCategories } from '../config/taxonomy.js';

describe('topic taxonomy', () => {
  it('maps common publisher tags to canonical topics', () => {
    expect(topicsForCategories(['Politics'])).toEqual(['politics']);
    expect(topicsForCategories(['Economy', 'Finance'])).toEqual(['business']);
    expect(topicsForCategories(['Sports', 'Football'])).toEqual(['sports']);
    expect(topicsForCategories(['Health'])).toEqual(['health']);
    expect(topicsForCategories(['Education'])).toEqual(['education']);
    expect(topicsForCategories(['Crime & Justice'])).toEqual(['justice']);
    expect(topicsForCategories(['Culture', 'Music'])).toEqual(['culture']);
    expect(topicsForCategories(['Environment', 'Climate'])).toEqual(['environment']);
    expect(topicsForCategories(['Technology'])).toEqual(['technology']);
    expect(topicsForCategories(['World News'])).toEqual(['news', 'world']);
    expect(topicsForCategories(['Opinion', 'Commentary'])).toEqual(['opinion']);
    expect(topicsForCategories(['Society', 'Women'])).toEqual(['society']);
    expect(topicsForCategories(['Religion'])).toEqual(['religion']);
  });

  it('maps video channel defaults and sorts/deduplicates topics', () => {
    expect(topicsForCategories(['National', 'News'])).toEqual(['news']);
    expect(topicsForCategories(['Sports', 'News'])).toEqual(['news', 'sports']);
    expect(topicsForCategories(['Politics', 'Commentary'])).toEqual(['opinion', 'politics']);
    expect(topicsForCategories(['Politics', 'Elections', 'Parliament'])).toEqual(['politics']);
  });

  it('handles empty, blank and unrecognized tags', () => {
    expect(topicsForCategories([])).toEqual([]);
    expect(topicsForCategories(undefined)).toEqual([]);
    expect(topicsForCategories(['  '])).toEqual([]);
    expect(topicsForCategories(['Miscellaneous Tag'])).toEqual(['other']);
    expect(topicsForCategories(['Politics', 'Miscellaneous Tag'])).toEqual(['other', 'politics']);
  });

  it('validates known canonical topic names', () => {
    for (const topic of TOPICS) expect(isTopic(topic)).toBe(true);
    expect(isTopic('Politics')).toBe(false);
    expect(isTopic('not-a-topic')).toBe(false);
  });
});
