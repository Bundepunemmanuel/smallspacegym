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

function getSeasonalContext() {
  const month = new Date().getMonth() + 1;
  const contexts = {
    1: 'January — New Year resolution season; renewed fitness motivation is a strong, authentic hook right now.',
    2: 'February — resolution energy is fading for many; "actually stick with it this time" framing can land well.',
    3: 'Early spring — people are starting to think about outdoor space again as weather improves.',
    4: 'Early spring — people are starting to think about outdoor space again as weather improves.',
    5: 'Late spring — balcony, patio, and outdoor-space ideas are especially timely right now.',
    6: 'Early summer — balcony, patio, and outdoor-space ideas are especially timely right now.',
    7: 'Summer — outdoor and balcony setups are at their most relevant.',
    8: 'Late summer — outdoor and balcony setups are still highly relevant.',
    9: 'September — "back to routine" fresh-start energy, similar to January but smaller.',
    10: 'Fall — people are moving activity back indoors as weather cools.',
    11: 'Late fall — indoor, cozy-season framing fits well.',
    12: 'December — indoor, cozy-season framing fits well; also the run-up to New Year resolution season.',
  };
  return contexts[month];
}

export async function runTopicScout(env, { maxPerCategory = 3 } = {}) {
  const { results: categories } = await env.DB
    .prepare('SELECT slug, name FROM categories WHERE validated = 1')
    .all();

  const summary = [];

  for (const category of categories) {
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

  const { results: exaResults, provider } = await webSearch(
    env,
    `${category.name} setup ideas for renters in a small apartment`,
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

TIMING (optional): ${getSeasonalContext()} Use only if naturally relevant.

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
