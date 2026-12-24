import type { DedupeIndex } from '../dedupe.js';

export interface IngestionOptions {
  /** Absolute epoch-ms timestamp after which no new source/page/channel starts. */
  deadlineAt?: number;
  /** Test seam: skip the post-ingestion image sweep so mocks stay focused. */
  skipImageBackfill?: boolean;
}

export interface FeedItem {
  link?: string;
  title?: string;
  pubDate?: string;
  creator?: string;
  content?: string;
  contentSnippet?: string;
  description?: string;
  categories?: string[];
  [key: string]: unknown;
}

export interface ExistingArticleMeta {
  id: number;
  link: string;
  title: string;
  imageUrl: string | null;
  description: string | null;
  category: string[];
  topics?: string[];
  teams?: string[];
  createdAt?: Date;
  archivedAt?: Date | null;
  source: string;
  paragraphs: string[];
  contentSource: string | null;
  contentAttempts: number;
}

/** A feed item plus its deduplication key and guaranteed title, resolved once per source. */
export interface PendingItem {
  item: FeedItem;
  link: string;
  title: string;
}

/** Shared per-run budget for bounded content repairs (feeds + sweep). */
export interface ContentRepairContext {
  deadlineAt: number;
  startedAt: number;
  repairs: number;
}

/** Mutable budgets and deadline shared by every phase of one ingestion run. */
export interface IngestionRunContext {
  deadlineAt: number;
  startedAt: number;
  imageFetches: number;
  contentRepairs: ContentRepairContext;
}

export type FeedDedupeIndex = DedupeIndex;

export interface FeedPassResult {
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  not_modified: number;
  created: number;
  updated: number;
  failed_items: number;
  deadline_reached: boolean;
}

export interface ContentRepairResult {
  attempted: number;
  repaired: number;
  deadline_reached: boolean;
}

export type IngestionPhaseStatus = 'ok' | 'partial' | 'skipped' | 'deadline' | 'error';

export interface FeedPhaseSummary {
  status: IngestionPhaseStatus;
  duration_ms: number;
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  not_modified: number;
  created: number;
  updated: number;
  failed_items: number;
}

export interface RepairPhaseSummary {
  status: IngestionPhaseStatus;
  duration_ms: number;
  attempted: number;
  repaired: number;
}

export interface ImagePhaseSummary {
  status: IngestionPhaseStatus;
  duration_ms: number;
  filled: number;
  revalidated: number;
  missing_remaining: number;
}

export interface SitemapPhaseSummary {
  status: IngestionPhaseStatus;
  duration_ms: number;
  ingested: number;
}

export interface VideoPhaseSummary {
  status: IngestionPhaseStatus;
  duration_ms: number;
  channels_attempted: number;
  channels_succeeded: number;
  channels_failed: number;
  channels_skipped: number;
  channels_backed_off: number;
  ingested: number;
  updated: number;
  skipped: number;
  errors: number;
}

export interface IngestionPhasesSummary {
  feeds: FeedPhaseSummary;
  repairs: RepairPhaseSummary;
  images: ImagePhaseSummary;
  sitemap: SitemapPhaseSummary;
  videos: VideoPhaseSummary;
}

export type IngestionRunStatus = 'ok' | 'partial' | 'failed' | 'skipped';

export interface IngestionRunSummary {
  status: IngestionRunStatus;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  deadline_reached: boolean;
  phases: IngestionPhasesSummary;
}
