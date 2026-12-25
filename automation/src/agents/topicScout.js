// Topic Scout — Agent 1 of 7
// Upgrades:
//  - Strict JSON object response ({"candidates": [...]}) for Groq json_object mode
//  - Token Jaccard semantic dedupe (catches near-duplicates, not just exact matches)
//  - Hard visualizability rule (rejects invisible mechanisms/specs that fail in photos)

import { STATUS, CATEGORY_CONSTRAINTS } from '../config.js';
import { webSearch } from '../lib/search.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { logRun } from '../lib/log.js';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'for', 'in', 'on', 'of', 'to', 'and', 'or', 'with', 'without',
  'your', 'that', 'this', 'from', 'at', 'by', 'no', 'how', 'under', 'over', 'into',
]);

// Pinterest pins typically take 4-6 weeks to get indexed and hit peak saves/clicks.
// Look ahead 35 days so Topic Scout pitches what renters will be searching when
// the pin actually peaks (e.g. late Dec -> late Jan resolution/indoor peak).
function getSeasonalContext(now = new Date()) {
  const peakDate = new Date(now.getTime() + 35 * 24 * 60 * 60 * 1000);
  const targetMonth = peakDate.getUTCMonth() + 1;
  const targetMonthName = peakDate.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

  const contexts = {
    1: 'January peak — New Year resolution and indoor winter workout wave; closet, under-bed, doorframe, and bedroom Pilates corner setups convert strongly.',
    2: 'February peak — mid-winter indoor consistency; simple "zero-excuse, grab-and-go" small-space setups that stay realistic after initial resolution hype.',
    3: 'March peak — early spring apartment refresh & decluttering; foldable, hidden, and closet-cleaning home gym setups.',
    4: 'April peak — spring warmth returning; balcony/patio workout setups and lighter morning stretch corners gain momentum.',
    5: 'May peak — late spring / outdoor season; balcony gym ideas, doorway setups, and summer-prep apartment toning corners.',
    6: 'June peak — summer heat & balcony mornings; outdoor balcony setups and quiet indoor air-conditioned corner kits.',
    7: 'July peak — midsummer outdoor/balcony setups plus heat-friendly compact indoor mat & Pilates corners.',
    8: 'August peak — late summer moving/lease-change season; strictly zero-drill, move-in/move-out safe gear for renters.',
    9: 'September peak — back-to-routine fall reset; structured apartment weekday workout corners and compact foldable equipment.',
    10: 'October peak — cooler weather pushing routines back indoors; indoor bedroom, closet, and doorway setups.',
    11: 'November peak — late fall cozy indoor workouts and pre-holiday small-space giftable gear setups.',
    12: 'December peak — winter indoor setups, compact bedroom Pilates corners, and early New Year space-saving prep.',
  };

  const searchAngles = {
    1: 'indoor winter new year apartment setup',
    2: 'indoor compact daily apartment routine setup',
    3: 'spring declutter hidden apartment storage',
    4: 'spring apartment balcony indoor setup',
    5: 'outdoor balcony small apartment workout',
    6: 'summer balcony apartment workout',
    7: 'small apartment summer mat corner',
    8: 'renter move in no drill apartment gym',
    9: 'fall back to routine small apartment gym',
    10: 'indoor fall small apartment workout setup',
    11: 'cozy indoor winter apartment workout gear',
    12: 'winter indoor small apartment home gym',
  };

  return {
    peakMonth: targetMonthName,
    promptHint: `Pinterest peak window (~5 weeks ahead: ${targetMonthName}): ${contexts[targetMonth]}`,
    searchSuffix: searchAngles[targetMonth],
  };
}

export async function runTopicScout(env, { maxPerCategory = 3 } = {}) {
  const { results: categories } = await env.DB
    .prepare('SELECT slug, name FROM categories WHERE validated = 1')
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
  const { results: exaResults, provider } = await webSearch(
    env,
    `${category.name} setup ideas for renters ${seasonal.searchSuffix}`,
    8
  );

  const researchNotes = exaResults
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
    if (jaccard >= 0.6) return true;
  }
  return false;
}

async function proposeCandidates(apiKey, { categoryName, categorySlug, existingKeywords, researchNotes, maxPerCategory }) {
  const categoryConstraint = CATEGORY_CONSTRAINTS[categorySlug] || '';

  const systemPrompt = `You are the Topic Scout for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. You propose brand-new, NARROW, single-idea page topics (one specific setup, product use, or trick — not a roundup).

CRITICAL #1 — REALITY: every topic must describe something real, physically sound, and actually sold or commonly done this way. Do NOT invent plausible-sounding combinations of words that don't correspond to a real product or safe method.

General rule on mounting: any attachment relying on surface grip alone (adhesive, magnets, suction cups, velcro, clip-on pressure fit) cannot safely hold real exercise load (bodyweight, kettlebells, dumbbells, heavy workout bands). Only genuine structural fasteners (tension-fit bars engineered for bodyweight load, bolted/weighted freestanding bases) belong for load-bearing gear.

General rule on modifying equipment: do NOT invent accessories bolted onto standalone products in a way that stops them functioning (e.g. a weighted base on an ab wheel), and never propose storage that damages gear (e.g. vacuum-sealing rubber bands).

CRITICAL #2 — CATEGORY FIT: every topic must genuinely match this specific category's defining constraint: ${categoryConstraint}

CRITICAL #3 — VISUALIZABILITY: every topic MUST be immediately recognizable in a single candid photo! Pick clear, unmistakable physical objects and placements (e.g., rolling underbed dumbbell bin, over-the-door band strap, folded flat workout bench leaning against a wall, vertical mat corner rack). Reject topics centered on invisible specs, tiny micro-clips, hidden internal mechanisms, or abstract tips that look ambiguous in a photograph.

TIMING (Pinterest ~35-day lead): ${getSeasonalContext().promptHint} Lean toward ideas that fit this upcoming wave when it matches the category naturally (never force fake holiday buzzwords).

Respond ONLY with JSON object: {"candidates": [{"keyword": "...", "rationale": "..."}]}`;

  const userPrompt = `Category: ${categoryName}

Ideas already covered in this category (do NOT propose duplicates or near-duplicates):
${existingKeywords.map((k) => `- ${k}`).join('\n')}

Recent research on what's out there for this category:
${researchNotes}

Propose up to ${maxPerCategory} new single-idea, clearly photographable topics. Return JSON object:
{"candidates": [{"keyword": "Over-the-Door Strap Anchor for Resistance Bands", "rationale": "One sentence why this is distinct, real, and easy to show in a single photo."}]}`;

  const parsed = requirePlainObject(
    await askGroqForJSON(apiKey, { systemPrompt, userPrompt, temperature: 0.6, maxTokens: 1024 }),
    'Topic Scout'
  );

  const list = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  return list
    .filter((c) => c && typeof c.keyword === 'string' && c.keyword.trim().length >= 8 && c.keyword.trim().length <= 100)
    .map((c) => ({
      keyword: c.keyword.trim(),
      rationale: typeof c.rationale === 'string' ? c.rationale.trim() : '',
    }))
    .slice(0, maxPerCategory);
}
