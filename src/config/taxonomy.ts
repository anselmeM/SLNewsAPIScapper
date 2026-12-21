/**
 * Canonical topic taxonomy.
 *
 * Publishers expose inconsistent raw tags/categories (and video categories are
 * static channel defaults), so raw `category` stays untouched for backward
 * compatibility while `topics` stores normalized slugs derived from it.
 */
export const TOPICS = [
  'politics',
  'business',
  'sports',
  'health',
  'education',
  'justice',
  'culture',
  'environment',
  'technology',
  'world',
  'opinion',
  'society',
  'religion',
  'news',
  'other',
] as const;

export type Topic = (typeof TOPICS)[number];

const TOPIC_RULES: ReadonlyArray<{ topic: Exclude<Topic, 'other'>; patterns: readonly RegExp[] }> = [
  {
    topic: 'politics',
    patterns: [
      /\bpolitic/,
      /\belection/,
      /\bgovernment\b/,
      /\bparliament\b/,
      /\bgovernance\b/,
      /\bpresident/,
      /\bminister/,
      /\bpolicy\b/,
      /\bcabinet\b/,
      /\bconstituenc/,
      /\bstate house\b/,
    ],
  },
  {
    topic: 'business',
    patterns: [
      /\bbusiness/,
      /\beconom/,
      /\bfinanc/,
      /\bbank/,
      /\bmarket/,
      /\btrade\b/,
      /\binvest/,
      /\btax(es)?\b/,
      /\bbudget\b/,
      /\bcompan/,
      /\bentrepren/,
      /\bcommerce\b/,
    ],
  },
  {
    topic: 'sports',
    patterns: [
      /\bsport/,
      /\bfootball/,
      /\bsoccer/,
      /\bleone stars\b/,
      /\bpremier league\b/,
      /\bafcon\b/,
      /\bathletic/,
      /\bbasketball/,
      /\bcricket\b/,
      /\btennis\b/,
      /\bboxing\b/,
      /\bgolf\b/,
      /\brugby\b/,
      /\bvolleyball\b/,
    ],
  },
  {
    topic: 'health',
    patterns: [
      /\bhealth/,
      /\bmedical/,
      /\bmedicine\b/,
      /\bhospital/,
      /\bdisease\b/,
      /\bcovid/,
      /\bdoctor/,
      /\bnurse/,
      /\bmental health\b/,
      /\bmalaria\b/,
      /\bebola\b/,
    ],
  },
  {
    topic: 'education',
    patterns: [
      /\beducat/,
      /\bschool/,
      /\buniversit/,
      /\bcollege\b/,
      /\bstudent/,
      /\bteacher/,
      /\bexam/,
      /\bwasce\b/,
      /\bnpac\b/,
    ],
  },
  {
    topic: 'justice',
    patterns: [
      /\bjustic/,
      /\bcourt\b/,
      /\bcrime\b/,
      /\bcriminal\b/,
      /\bpolice\b/,
      /\blaw\b/,
      /\blegal\b/,
      /\barrest/,
      /\bprison\b/,
      /\bcorrupt/,
      /\bprosecut/,
      /\bverdict\b/,
    ],
  },
  {
    topic: 'culture',
    patterns: [
      /\bculture/,
      /\barts?\b/,
      /\bmusic/,
      /\bfilm/,
      /\bmovie/,
      /\bentertain/,
      /\btheat/,
      /\bfestival/,
      /\bfashion/,
      /\blifestyle/,
      /\bcelebrity/,
    ],
  },
  {
    topic: 'environment',
    patterns: [
      /\benvironment/,
      /\bclimate/,
      /\bweather\b/,
      /\bconservation\b/,
      /\bpollution\b/,
      /\benergy\b/,
      /\bmining\b/,
      /\bagricultur/,
      /\bforest/,
      /\bwater\b/,
      /\bdisaster\b/,
      /\bflood/,
    ],
  },
  {
    topic: 'technology',
    patterns: [
      /\btechnolog/,
      /\btech\b/,
      /\bdigital\b/,
      /\binternet\b/,
      /\bscience/,
      /\binnovation\b/,
      /\bstartup/,
      /\btelecom/,
      /\bmobile\b/,
      /\bcyber/,
      /\bai\b/,
    ],
  },
  {
    topic: 'world',
    patterns: [
      /\bworld\b/,
      /\binternational\b/,
      /\bglobal\b/,
      /\bafrica/,
      /\bforeign\b/,
      /\bdiplomat/,
      /\bmigration\b/,
      /\bunited nations\b/,
      /\becowas\b/,
    ],
  },
  {
    topic: 'opinion',
    patterns: [
      /\bopinion\b/,
      /\beditorial\b/,
      /\bcommentary\b/,
      /\bcolumn\b/,
      /\banalysis\b/,
      /\bperspective\b/,
      /\bletter/,
    ],
  },
  {
    topic: 'society',
    patterns: [
      /\bsociety\b/,
      /\bcommunity\b/,
      /\bsocial\b/,
      /\bgender\b/,
      /\bwomen\b/,
      /\byouth\b/,
      /\bfamily\b/,
      /\bhuman rights\b/,
      /\bcivil society\b/,
      /\bngos?\b/,
    ],
  },
  {
    topic: 'religion',
    patterns: [
      /\breligion\b/,
      /\bfaith\b/,
      /\bchurch\b/,
      /\bmosque\b/,
      /\bmuslim\b/,
      /\bchristian\b/,
      /\bprayer\b/,
      /\bramadan\b/,
      /\beid\b/,
      /\bchristmas\b/,
    ],
  },
  {
    topic: 'news',
    patterns: [
      /\bnews\b/,
      /\bnational\b/,
      /\blocal\b/,
      /\bbreaking\b/,
      /\bbroadcast\b/,
      /\bheadline/,
      /\bupdate\b/,
      /\bgeneral\b/,
      /\bpress\b/,
      /\bmedia\b/,
    ],
  },
];

export function isTopic(value: string): value is Topic {
  return (TOPICS as readonly string[]).includes(value);
}

/** Maps raw publisher tags or channel categories to sorted canonical topics. */
export function topicsForCategories(categories: readonly string[] | null | undefined): Topic[] {
  const topics = new Set<Topic>();
  for (const category of categories ?? []) {
    const text = String(category ?? '')
      .trim()
      .toLowerCase();
    if (!text) continue;
    let matched = false;
    for (const rule of TOPIC_RULES) {
      if (rule.patterns.some((pattern) => pattern.test(text))) {
        topics.add(rule.topic);
        matched = true;
      }
    }
    if (!matched) topics.add('other');
  }
  return Array.from(topics).sort();
}
