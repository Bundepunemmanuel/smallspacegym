// Shared config for the Apartment Paws 100% stock-only automation pipeline.
// Category validity lives in D1 (categories.validated).

export const SITE_NAME = 'Apartment Paws';
export const DEFAULT_SITE_BASE_URL = 'https://apartmentpaws.vercel.app';

export function getSiteBaseUrl(env) {
  return String(env?.SITE_BASE_URL || DEFAULT_SITE_BASE_URL).replace(/\/+$/, '');
}

// Keep backwards-compatible named export for modules that don't have env handy.
export const SITE_BASE_URL = DEFAULT_SITE_BASE_URL;

export const POSTING_CAP = {
  min: 5,
  max: 10, // safe Pinterest daily ceiling
};

// Daily target across all 5 stock-only pet boards (2 pins per wave x 4 waves = 8/day).
// Zero AI image generation, zero Cloudflare Workers AI Neurons consumed.
export const DAILY_POSTING_CAP = 8;
export const DAILY_STOCK_BOARD_CAP = 8;
export const DAILY_AI_BOARD_CAP = 0;

// Legacy Neuron constants retained so /debug/usage stays backward-compatible.
export const NEURON_DAILY_LIMIT = 10000;
export const NEURON_SAFETY_MARGIN = 400;
export const MODEL_IMAGE_PRIMARY = 'stock:pixabay';
export const MODEL_IMAGE_FALLBACK = 'stock:openverse';
export const IMAGE_GEN_WIDTH = 768;
export const IMAGE_GEN_HEIGHT = 1152;

export const PIN_WIDTH = 1000;
export const PIN_HEIGHT = 1500; // 2:3 vertical, Pinterest's recommended pin size

// Nested-by-category file structure: /{category_slug}/{slug}.html
export function buildFilePath(categorySlug, title) {
  return `${categorySlug}/${slugify(title)}.html`;
}

export function buildUrl(siteBaseUrl, categorySlug, title) {
  const base = String(siteBaseUrl || DEFAULT_SITE_BASE_URL).replace(/\/+$/, '');
  return `${base}/${buildFilePath(categorySlug, title)}`;
}

// Clean hero image for the article page (no text overlay)
export function deriveHeroImageFileName(filePath) {
  const [categorySlug, htmlFileName] = filePath.split('/');
  const slug = htmlFileName.replace(/\.html$/, '');
  return `${categorySlug}-${slug}.jpg`;
}

// Separate Pinterest pin image (with bottom scrim + wrapped Montserrat caption)
export function derivePinImageFileName(filePath) {
  return deriveHeroImageFileName(filePath);
}

export function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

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

export const BRAND_BOARDS = [
  { slug: 'pet-hair-sofa-protection', nav: 'Sofa Care', label: 'Pet Hair & Sofa Protection', file: 'pet-hair-sofa-protection.html' },
  { slug: 'senior-dog-joint-comfort', nav: 'Senior Dogs', label: 'Senior Dog Joint & Floor Comfort', file: 'senior-dog-joint-comfort.html' },
  { slug: 'apartment-dog-enrichment', nav: 'Enrichment', label: 'Bored Dog & Quiet Enrichment', file: 'apartment-dog-enrichment.html' },
  { slug: 'cat-window-corners', nav: 'Cats', label: 'Cat Window & Scratch-Safe Corners', file: 'cat-window-corners.html' },
  { slug: 'mess-free-feeding-odor', nav: 'Feeding', label: 'Mess-Free Feeding & Odor Control', file: 'mess-free-feeding-odor.html' },
];

// ALL 5 Apartment Paws boards are strictly stock-only (0 AI generation, 0 Neurons).
export const STOCK_ONLY_CATEGORIES = new Set(BRAND_BOARDS.map((b) => b.slug));

// Expected animal species per board so stock photo filtering prevents wrong-pet photos.
export const CATEGORY_SPECIES = {
  'pet-hair-sofa-protection': 'pet',
  'senior-dog-joint-comfort': 'dog',
  'apartment-dog-enrichment': 'dog',
  'cat-window-corners': 'cat',
  'mess-free-feeding-odor': 'pet',
};

// Proven high-volume vertical Pixabay fallback queries per board.
export const CATEGORY_STOCK_FALLBACKS = {
  'pet-hair-sofa-protection': [
    'dog sleeping sofa home',
    'cat sleeping couch blanket',
    'dog couch living room',
    'fluffy dog sofa blanket',
  ],
  'senior-dog-joint-comfort': [
    'old dog sleeping bed',
    'golden retriever dog bed',
    'dog resting floor rug',
    'senior dog sleeping home',
  ],
  'apartment-dog-enrichment': [
    'dog playing home rug',
    'corgi dog indoor home',
    'puppy toy living room',
    'dog resting rug floor',
  ],
  'cat-window-corners': [
    'cat sitting window sun',
    'tabby cat window home',
    'cat scratching post indoor',
    'cat sleeping sunlit window',
  ],
  'mess-free-feeding-odor': [
    'dog eating bowl floor',
    'cat food bowl home',
    'pet water bowl floor',
    'dog kitchen bowl indoor',
  ],
};

// Single source of truth for what each board covers (used by Topic Scout & Viability Checker).
export const CATEGORY_CONSTRAINTS = {
  'pet-hair-sofa-protection':
    'the idea must solve pet shedding, embedded fur, muddy paws, or upholstery wear on sofas, throws, rugs, or bedding inside a home or apartment — NOT generic grooming-salon cuts or outdoor baths',
  'senior-dog-joint-comfort':
    'the idea must help older, stiff, or low-mobility dogs stay comfortable and avoid slipping on indoor hardwood/tile (orthopedic beds, non-slip runners, couch ramps, low step-in resting spots) — NOT veterinary drugs or surgical claims',
  'apartment-dog-enrichment':
    'the idea must provide calm, quiet indoor mental stimulation or boredom relief for apartment dogs (snuffle mats, lick mats, slow feeders, scent games, quiet chew setups, calming beds) — NOT noisy fetch toys, backyard agility, or loud bark collars',
  'cat-window-corners':
    'the idea must focus on compact indoor vertical territory, sunny window lounging, scratching redirection, or trim/sofa protection for apartment cats — NOT massive outdoor catios or permanent drywall demolition',
  'mess-free-feeding-odor':
    'the idea must contain feeding spills, protect wood floors, store kibble cleanly, or reduce indoor pet/litter odor in small rooms (silicone trays, ceramic/stainless bowls, sealed bins, HEPA/carbon purifiers, enzyme cleaning habits) — NOT outdoor kennel hosing',
};

// Hard visual fail checks injected into blind Image QA per category.
export const CATEGORY_VISUAL_FAIL_RULES = {
  'pet-hair-sofa-protection':
    'Must show a real dog or cat indoors on/near furniture, sofa, blanket, bed, or rug. Fail if it shows wild animals, cartoons, outdoor street scenes, or visible brand logos/watermarks.',
  'senior-dog-joint-comfort':
    'Must show a real dog indoors resting/standing calmly on a bed, cushion, rug, or home floor. Fail if it shows a cat, outdoor park/street action, distressed/injured animal, cartoon, or text/watermark.',
  'apartment-dog-enrichment':
    'Must show a real dog indoors (or cozy home floor/rug/living room) playing calmly, sniffing, resting, or eating. Fail if it shows a cat, wild animal, aggressive/scary dog, cartoon, collage, or text/watermark.',
  'cat-window-corners':
    'Must show a real cat indoors near a window, perch, sofa, scratching surface, or cozy home corner. Fail if it shows a dog, wild big cat, cartoon, outdoor street alley, or text/watermark.',
  'mess-free-feeding-odor':
    'Must show a real dog or cat indoors near a food/water bowl, feeding spot, tidy floor corner, or clean home interior. Fail if it looks messy/dirty/unsanitary, shows outdoor livestock, cartoon, or readable brand logos/watermarks.',
};
