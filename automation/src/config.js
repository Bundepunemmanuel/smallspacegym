// Shared config for the Small Space Gym automation pipeline.
// Category validity itself lives in D1 (categories.validated) — this file holds
// constants that aren't per-category data.

export const POSTING_CAP = {
  min: 5,
  max: 10, // confirmed ceiling: auto-pinning 20+/day risks Pinterest's spam filter
};

// Assembler's actual enforced daily limit — chosen within the 5-10 range above.
export const DAILY_POSTING_CAP = 8;
export const DAILY_STOCK_BOARD_CAP = 2; // pilates-workout-corners (0 Neurons)
export const DAILY_AI_BOARD_CAP = DAILY_POSTING_CAP - DAILY_STOCK_BOARD_CAP; // 6 AI boards/day

// Cloudflare Workers AI free-tier budget (resets daily at 00:00 UTC)
export const NEURON_DAILY_LIMIT = 10000;
export const NEURON_SAFETY_MARGIN = 400;

// Image generation models & sizing
// Generate at 768x1152 (0.88 MP, exact 2:3 ratio, under 1 MP tier) then upscale
// to 1000x1500 for Pinterest. Saves Neurons vs generating at 1.5 MP directly.
export const MODEL_IMAGE_PRIMARY = '@cf/black-forest-labs/flux-2-klein-9b';
export const MODEL_IMAGE_FALLBACK = '@cf/black-forest-labs/flux-2-dev';
export const IMAGE_GEN_WIDTH = 768;
export const IMAGE_GEN_HEIGHT = 1152;
export const PIN_WIDTH = 1000;
export const PIN_HEIGHT = 1500; // 2:3 vertical, Pinterest's recommended pin size

// Nested-by-category file structure:
// /{category_slug}/{keyword-slug}.html
export function buildFilePath(categorySlug, keyword) {
  const keywordSlug = slugify(keyword);
  return `${categorySlug}/${keywordSlug}.html`;
}

export function buildUrl(siteBaseUrl, categorySlug, keyword) {
  return `${siteBaseUrl}/${buildFilePath(categorySlug, keyword)}`;
}

// Clean hero image for the article page (no text overlay)
export function deriveHeroImageFileName(filePath) {
  const [categorySlug, htmlFileName] = filePath.split('/');
  const slug = htmlFileName.replace(/\.html$/, '');
  return `${categorySlug}-${slug}.jpg`;
}

// Separate Pinterest pin image (with clean bottom scrim + wrapped caption)
export function derivePinImageFileName(filePath) {
  return deriveHeroImageFileName(filePath);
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
  NEEDS_MANUAL_CHECK: 'needs_manual_check',
  ERROR_STUCK: 'error_stuck',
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

// Boards that strictly use real free stock photos (Pexels / Unsplash / Pixabay)
// and NEVER call Workers AI image generation.
export const STOCK_ONLY_CATEGORIES = new Set(['pilates-workout-corners']);

// Single source of truth for what each category is actually about.
export const CATEGORY_CONSTRAINTS = {
  'closet-gym': 'the idea must specifically use part of a closet (a shelf, the rod, the floor, the door) — not just be small or apartment-friendly in general',
  'under-bed-storage': 'the idea must specifically use the space under a bed — not generic storage that could go anywhere',
  'balcony-gym': 'the idea must specifically be set up on a balcony or similar small outdoor space — not an indoor idea',
  'no-drill-mounts': 'the idea must specifically be about a wall, door, or ceiling MOUNTING method that avoids drilling — not just any equipment that happens not to require drilling (a freestanding leg press, for example, was never going to be drilled into anything, so it does not belong here)',
  'foldable-equipment': 'the folding/collapsing mechanism must be the actual point of the idea, not incidental',
  'doorframe-bars': 'the idea must specifically involve a bar or attachment mounted in a doorframe or doorway',
  'pilates-workout-corners': 'the idea must specifically be a compact, renter-safe home Pilates, yoga, toning, or low-impact workout corner setup or small gear kit for apartments (mat, fabric bands, ankle weights, Pilates ring or bar, slim dumbbells, walking pad) — NOT generic influencer physique advice, weight-loss claims, or commercial gym setups',
};

// Hard visual fail checks injected into blind Image QA per category.
export const CATEGORY_VISUAL_FAIL_RULES = {
  'closet-gym': 'Must clearly show an actual closet (rod, door jamb, closet shelf, or narrow alcove). Fail if it looks like an open living room or bedroom wall.',
  'under-bed-storage': 'Must clearly show storage sliding under or sitting directly beneath a real bed frame. Fail if the container clips through the mattress/bedskirt or sits randomly beside the bed with no clearance.',
  'balcony-gym': 'Must clearly show an outdoor apartment balcony with railing and outdoor light. Fail if it looks indoors.',
  'no-drill-mounts': 'CRITICAL: Fail immediately if ANY screws, bolts, wall anchor plates, screwed-in steel flanges, ceiling brackets with holes, or permanent drilled hardware are visible. Also fail if a workout strap is merely looped onto a doorknob latch.',
  'foldable-equipment': 'Must clearly show an actual folding hinge, flat-folded profile, or collapsed gear resting cleanly. Fail if the frame looks like random abstract tubing, a stage truss, or an unfolded bulky machine.',
  'doorframe-bars': 'Must clearly show a horizontal bar mounted across the actual doorway opening/trim. Fail if it attaches to a doorknob, hovers mid-air, or has visible screws driven into the trim.',
  'pilates-workout-corners': 'Must show a clean, realistic home/apartment Pilates, yoga, stretching, or compact toning corner/equipment (mat, light dumbbells, resistance bands, ankle weights, Pilates ring/ball, or walking pad). Fail if it shows a crowded commercial gym, heavy machines, unrelated selfie/mirror pose, or visible brand logos/watermarks.',
};
