// Shared config for the Small Space Gym automation pipeline.
// Category validity itself lives in D1 (categories.validated) — this file holds
// constants that aren't per-category data.

export const POSTING_CAP = {
  min: 5,
  max: 10, // confirmed ceiling: auto-pinning 20+/day risks Pinterest's spam filter
};

// Assembler's actual enforced daily limit — chosen within the 5-10 range above.
export const DAILY_POSTING_CAP = 8;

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
  REJECTED_NOT_REAL: 'rejected_not_real',
  REJECTED_OFF_CATEGORY: 'rejected_off_category',
  QA_DISPUTED: 'qa_disputed',
  CAPTION_MISMATCH: 'caption_mismatch',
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

// Single source of truth for what each category is actually about, beyond
// the general "small space gym" theme — used by both Topic Scout (so it
// doesn't propose off-topic ideas) and Viability Checker (so it has a
// backstop if one slips through anyway, e.g. a leg press proposed under
// "no-drill-mounts" despite having nothing to do with mounting at all).
export const CATEGORY_CONSTRAINTS = {
  'closet-gym': 'the idea must specifically use part of a closet (a shelf, the rod, the floor, the door) — not just be small or apartment-friendly in general',
  'under-bed-storage': 'the idea must specifically use the space under a bed — not generic storage that could go anywhere',
  'balcony-gym': 'the idea must specifically be set up on a balcony or similar small outdoor space — not an indoor idea',
  'no-drill-mounts': 'the idea must specifically be about a wall, door, or ceiling MOUNTING method that avoids drilling — not just any equipment that happens not to require drilling (a freestanding leg press, for example, was never going to be drilled into anything, so it does not belong here)',
  'foldable-equipment': 'the folding/collapsing mechanism must be the actual point of the idea, not incidental',
  'doorframe-bars': 'the idea must specifically involve a bar or attachment mounted in a doorframe or doorway',
};
