// Topic Scout — Agent 1 of 7 (Apartment Paws)
// Proposes narrow, practical, renter-safe apartment dog & cat problem-solver
// topics that pair naturally with real indoor dog/cat stock photography.

import { STATUS, CATEGORY_CONSTRAINTS } from '../config.js';
import { webSearch } from '../lib/search.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { logRun } from '../lib/log.js';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'for', 'in', 'on', 'of', 'to', 'and', 'or', 'with', 'without',
  'your', 'that', 'this', 'from', 'at', 'by', 'no', 'how', 'under', 'over', 'into',
  'apartment', 'small', 'space',
]);

// Pinterest pins typically peak 4-6 weeks after publishing.
function getSeasonalContext(now = new Date()) {
  const peakDate = new Date(now.getTime() + 35 * 24 * 60 * 60 * 1000);
  const targetMonth = peakDate.getUTCMonth() + 1;
  const targetMonthName = peakDate.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

  const contexts = {
    1: 'January peak — indoor winter restlessness, dry cold-floor joint stiffness for senior dogs, static pet hair on sofas, and fresh-start apartment cleaning.',
    2: 'February peak — cabin-fever indoor enrichment, washable bedding refreshes, and quiet apartment routines for bored dogs.',
    3: 'March peak — spring shedding begins heavily; sofa hair protection, deshedding routines, muddy-paw entryway mats, and airing out winter pet odor.',
    4: 'April peak — heavy spring shedding, open-window cat lounging, muddy-paw spill trays, and spring cleaning rugs.',
    5: 'May peak — late spring shedding & sunny window perches for cats, lighter washable throws, and allergy/dander air purification.',
    6: 'June peak — warm-weather hydration spills, cooling/breathable beds for senior dogs, and low-odor litter/feeding corners.',
    7: 'July peak — summer heat indoor naps, quiet afternoon dog enrichment, and fresh odor control in warm apartments.',
    8: 'August peak — late-summer moving season for renters; deposit-safe runners, scratch-safe cat corners, and easy-clean feeding mats.',
    9: 'September peak — back-to-routine workdays causing dog boredom/barking, fall shedding ramp-up, and window sunspots for cats.',
    10: 'October peak — fall shedding & cooler drafts on hardwood floors; cozy orthopedic beds, snug window perches, and washable sofa covers.',
    11: 'November peak — pre-holiday guest prep; pet hair cleanup, odor control, and calm enrichment for dogs during busy evenings.',
    12: 'December peak — winter indoor comfort, senior dog warmth/traction, quiet enrichment on rainy/cold days, and tidy small-room feeding.',
  };

  const searchAngles = {
    1: 'winter indoor apartment pet care',
    2: 'bored indoor dog apartment winter',
    3: 'spring shedding pet hair sofa',
    4: 'spring muddy paws dog cat home',
    5: 'cat window perch apartment dander',
    6: 'summer apartment pet cooling hydration',
    7: 'indoor dog enrichment apartment summer',
    8: 'renter pet apartment moving setup',
    9: 'dog alone apartment quiet enrichment',
    10: 'fall shedding cozy pet apartment',
    11: 'apartment pet odor guests hair',
    12: 'winter senior dog warm apartment',
  };

  return {
    peakMonth: targetMonthName,
    promptHint: `Pinterest peak window (~5 weeks ahead: ${targetMonthName}): ${contexts[targetMonth]}`,
    searchSuffix: searchAngles[targetMonth],
  };
}

export async function runTopicScout(env, { maxPerCategory = 3 } = {}) {
  const { results: categories } = await env.DB
    .prepare('SELECT slug, name FROM categories WHERE validated = 1 ORDER BY slug')
    .all();

  const summary = [];

  for (const category of categories) {
    if (!CATEGORY_CONSTRAINTS[category.slug]) {
      summary.push({ category: category.slug, skipped: 'no_category_constraint_configured' });
      continue;
    }
    try {
      const { inserted, skippedDupes, provider } = await scoutCategory(env, category, maxPerCategory);
      summary.push({
        category: category.slug,
        proposed: inserted.length,
        skipped_dupes: skippedDupes,
        titles: inserted,
        search_provider: provider,
      });
      await logRun(env, 'topic_scout', null, 'ok', `${category.slug}: proposed ${inserted.length}, skipped ${skippedDupes} dupes (via ${provider})`);
    } catch (err) {
      summary.push({ category: category.slug, error: err.message });
      await logRun(env, 'topic_scout', null, 'error', `${category.slug}: ${err.message}`);
    }
  }

  return summary;
}

async function scoutCategory(env, category, maxPerCategory) {
  const { results: existing } = await env.DB
    .prepare('SELECT keyword, title FROM topics WHERE category_slug = ?')
    .bind(category.slug)
    .all();

  const existingKeywords = existing.map((r) => r.keyword);
  const existingPool = existing.flatMap((r) => [r.keyword, r.title].filter(Boolean));

  const seasonal = getSeasonalContext();
  const { results: searchResults, provider } = await webSearch(
    env,
    `${category.name} apartment tips ${seasonal.searchSuffix}`,
    8
  );

  const researchNotes = searchResults
    .map((r, i) => `${i + 1}. ${r.title} — ${(r.highlight || '').slice(0, 220)}`)
    .join('\n');

  const candidates = await proposeCandidates(env.GROQ_API_KEY, {
    categoryName: category.name,
    categorySlug: category.slug,
    existingKeywords,
    researchNotes,
    maxPerCategory,
  });

  const inserted = [];
  let skippedDupes = 0;

  for (const candidate of candidates) {
    if (isNearDuplicate(candidate.keyword, existingPool)) {
      skippedDupes++;
      continue;
    }

    try {
      await env.DB
        .prepare(
          `INSERT INTO topics (category_slug, keyword, title, source, status)
           VALUES (?, ?, ?, 'scout', ?)`
        )
        .bind(category.slug, candidate.keyword, candidate.keyword, STATUS.PROPOSED)
        .run();
      inserted.push(candidate.keyword);
      existingPool.push(candidate.keyword);
    } catch (err) {
      if (!String(err.message).includes('UNIQUE')) throw err;
      skippedDupes++;
    }
  }

  return { inserted, skippedDupes, provider };
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokenizeContent(text) {
  return new Set(
    normalize(text)
      .split(' ')
      .filter((t) => t.length > 2 && !STOP_WORDS.has(t))
  );
}

function isNearDuplicate(candidate, existingList) {
  const normCandidate = normalize(candidate);
  const candTokens = tokenizeContent(candidate);

  for (const existing of existingList) {
    if (normalize(existing) === normCandidate) return true;
    if (candTokens.size < 2) continue;

    const exTokens = tokenizeContent(existing);
    if (exTokens.size < 2) continue;

    let overlap = 0;
    for (const tok of candTokens) {
      if (exTokens.has(tok)) overlap++;
    }
    const union = candTokens.size + exTokens.size - overlap;
    const jaccard = union > 0 ? overlap / union : 0;
    if (jaccard >= 0.58) return true;
  }
  return false;
}

async function proposeCandidates(apiKey, { categoryName, categorySlug, existingKeywords, researchNotes, maxPerCategory }) {
  const categoryConstraint = CATEGORY_CONSTRAINTS[categorySlug] || '';

  const systemPrompt = `You are the Topic Scout for Apartment Paws, a Pinterest affiliate publication solving real, everyday problems for dog and cat owners in small apartments and rentals. You propose brand-new, NARROW, single-idea page topics (one concrete setup, product type, or habit — never a roundup).

RULES:
1. REAL & SAFE: Every topic must involve real, widely sold pet gear or sound everyday habits. Never give veterinary medical claims, cure promises, toxic home remedies, or unsafe unsupervised advice (e.g., never tell owners to leave dogs alone with loose fabric chews or mount perches without checking glass).
2. CATEGORY FIT: Strictly match this category constraint: ${categoryConstraint}
3. STOCK-PHOTO FRIENDLY: Every topic must pair easily with an ordinary real indoor dog or cat photograph (e.g. a dog resting on a sofa cover, senior dog on a bed/rug, corgi sniffing on a living room rug, cat lounging in a sunlit window, dog/cat eating from a bowl on the floor). Avoid hyper-obscure gadgets that don't photograph well in normal lifestyle shots.
4. UNBRANDED: Do NOT name specific commercial brands.
5. ANTI-SLOP: Never propose generic roundups or hype ("Top 5", "Best", "Ultimate", "Must-Have", "Essential", "Game-Changer", "Elevate"). Pitch one specific physical setup solving one clear daily apartment pet problem.
6. TIMING (Pinterest ~35-day lead): ${getSeasonalContext().promptHint}

Respond ONLY with JSON object: {"candidates": [{"keyword": "...", "rationale": "..."}]}`;

  const userPrompt = `Category: ${categoryName} (${categorySlug})

Ideas already covered in this category (do NOT duplicate or closely repeat):
${existingKeywords.map((k) => `- ${k}`).join('\n') || '(none yet)'}

Recent research notes:
${researchNotes || '(none)'}

Propose up to ${maxPerCategory} new single-idea, problem-first topics. Return JSON object:
{"candidates": [{"keyword": "Washable Silicone-Backed Couch Cover for Heavy Shedders", "rationale": "One sentence why this solves real apartment pain and pairs with a dog-on-sofa photo."}]}`;

  const parsed = requirePlainObject(
    await askGroqForJSON(apiKey, { systemPrompt, userPrompt, temperature: 0.6, maxTokens: 1024 }),
    'Topic Scout'
  );

  const SLOP_KEYWORD_RE = /\b(top\s*\d+|ultimate|must[- ]have|game[- ]changer|elevate|transform|secret|miracle|best\s+of)\b/i;
  const list = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  return list
    .filter((c) => c && typeof c.keyword === 'string' && c.keyword.trim().length >= 8 && c.keyword.trim().length <= 100 && !SLOP_KEYWORD_RE.test(c.keyword))
    .map((c) => ({
      keyword: c.keyword.trim(),
      rationale: typeof c.rationale === 'string' ? c.rationale.trim() : '',
    }))
    .slice(0, maxPerCategory);
}
