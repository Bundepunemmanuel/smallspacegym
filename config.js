// Shared config for the Small Space Gym automation pipeline.
// Category validity itself lives in D1 (categories.validated) — this file holds
// constants that aren't per-category data.

export const POSTING_CAP = {
  min: 5,
  max: 10, // confirmed ceiling: auto-pinning 20+/day risks Pinterest's spam filter
};

// Nested-by-category file structure, as decided:
// /{category_slug}/{keyword-slug}.html
export function buildFilePath(categorySlug, keyword) {
  const keywordSlug = slugify(keyword);
  return `${categorySlug}/${keywordSlug}.html`;
}

export function buildUrl(siteBaseUrl, categorySlug, keyword) {
  return `${siteBaseUrl}/${buildFilePath(categorySlug, keyword)}`;
}

export function slugify(text) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80); // keep file paths sane
}

// Pipeline status constants — keeps string literals consistent across agents.
export const STATUS = {
  PROPOSED: 'proposed',
  VIABLE: 'viable',
  REJECTED_SATURATED: 'rejected_saturated',
  REJECTED_NO_VOLUME: 'rejected_no_volume',
  WRITING: 'writing',
  WRITTEN: 'written',
  CLAIMS_PENDING: 'claims_pending',
  CLAIMS_FAILED: 'claims_failed',
  IMAGE_PENDING: 'image_pending',
  IMAGE_FAILED: 'image_failed',
  QA_PENDING: 'qa_pending',
  QA_FAILED: 'qa_failed',
  QUEUED_FOR_REVIEW: 'queued_for_review',
  APPROVED: 'approved',
  REJECTED_BY_HUMAN: 'rejected_by_human',
  PUBLISHED: 'published',
};

export const SITE_BASE_URL = 'https://smallspacegym.vercel.app';
