// Topic Scout — Agent 1 of 7
//
// For each VALIDATED category (categories.validated = 1 in D1):
//  1. Pull every keyword already known for that category (flagship ideas +
//     anything already proposed/published) so we never propose a duplicate.
//  2. Research the current landscape via webSearch (Exa, falling back to
//     Tavily automatically if Exa errors).
//  3. Ask Groq to propose a handful of brand-new, narrow, single-idea topics
//     that don't semantically overlap with what's already covered.
//  4. Dedupe once more (normalized string match) and insert as status='proposed'.
//
// Garage/basement/backyard stay untouched here because they're seeded with
// validated = 0 until the keyword viability audit is run — the WHERE clause
// below is the actual enforcement of that rule, not just a comment.

import { STATUS, CATEGORY_CONSTRAINTS } from '../config.js';
import { webSearch } from '../lib/search.js';
import { askGroqForJSON } from '../lib/groq.js';
import { logRun } from '../lib/log.js';

// Light-touch seasonal awareness — not a new agent, just context fed into
// the existing prompt, since fitness/home-organization content genuinely
// swings seasonally (January resolution surge, summer favoring outdoor
// content, etc.) and ignoring that was leaving real signal on the table.
// Northern Hemisphere assumed, matching the site's stated US-primary audience.
function getSeasonalContext() {
  const month = new Date().getMonth() + 1; // 1-12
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
      const { inserted, provider } = await scoutCategory(env, category, maxPerCategory);
      summary.push({ category: category.slug, proposed: inserted.length, titles: inserted, search_provider: provider });
      await logRun(env, 'topic_scout', null, 'ok', `${category.slug}: proposed ${inserted.length} (via ${provider})`);
    } catch (err) {
      summary.push({ category: category.slug, error: err.message });
      await logRun(env, 'topic_scout', null, 'error', `${category.slug}: ${err.message}`);
    }
  }

  return summary;
}

async function scoutCategory(env, category, maxPerCategory) {
  const { results: existing } = await env.DB
    .prepare('SELECT keyword FROM topics WHERE category_slug = ?')
    .bind(category.slug)
    .all();
  const existingKeywords = existing.map((r) => r.keyword);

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
  for (const candidate of candidates) {
    const isDuplicate = existingKeywords.some(
      (k) => normalize(k) === normalize(candidate.keyword)
    );
    if (isDuplicate) continue;

    try {
      await env.DB
        .prepare(
          `INSERT INTO topics (category_slug, keyword, title, source, status)
           VALUES (?, ?, ?, 'scout', ?)`
        )
        .bind(category.slug, candidate.keyword, candidate.keyword, STATUS.PROPOSED)
        .run();
      inserted.push(candidate.keyword);
    } catch (err) {
      // UNIQUE constraint — a near-duplicate slipped through normalize() but
      // D1's exact UNIQUE(category_slug, keyword) caught it. Skip quietly.
      if (!String(err.message).includes('UNIQUE')) throw err;
    }
  }

  return { inserted, provider };
}

function normalize(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function proposeCandidates(apiKey, { categoryName, categorySlug, existingKeywords, researchNotes, maxPerCategory }) {
  const categoryConstraint = CATEGORY_CONSTRAINTS[categorySlug] || '';

  const systemPrompt = `You are the Topic Scout for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. You propose brand-new, NARROW, single-idea page topics (one specific setup, product use, or trick — not a roundup).

CRITICAL #1 — REALITY: every topic must describe something real, physically sound, and actually sold or commonly done this way. Do NOT invent a plausible-sounding combination of real words that doesn't correspond to a real product or safe method.

General rule on mounting, not a list of examples to dodge around: any attachment that relies on SURFACE GRIP rather than a genuine structural fastener — adhesive, magnets, suction cups, velcro/hook-and-loop, clip-on pressure fit, anything that just sticks or clings — cannot safely hold real exercise load. This applies to ANY gear that bears bodyweight (pull-up bars, suspension trainers, dip stations), swung/dynamic weight (kettlebells, dumbbells), or real tension (resistance bands actually used for a workout, not light decorative stretch). If a setup attaches load-bearing gear to a door, wall, railing, or ceiling via surface grip alone, it does not belong in this category — it needs a genuine structural fastener (a screw-in bracket, a door-frame tension fit actually engineered and rated for that load, a bolted mount) or a freestanding/weighted base that doesn't attach to anything at all.

General rule on modifying equipment: do NOT invent an accessory, base, or modification bolted onto a real standalone product in a way that contradicts how that product actually works or is used. In particular, do not add a weighted base, counterweight, or stabilizing mount to equipment that needs to move or roll freely to function (an ab wheel/roller, for example — a base would stop it rolling entirely, so this doesn't exist and couldn't work).

Also never invent a storage or care method that would damage the gear (e.g. vacuum-sealing rubber resistance bands degrades the rubber — don't propose this).

If you are not confident a specific setup is something genuinely manufactured, sold, or done this way in real life, do not propose it — find a real, verifiable variant instead, even if it's less novel-sounding.

CRITICAL #2 — CATEGORY FIT: every topic must genuinely match this specific category's defining constraint, not just the general small-space-gym theme. For THIS category specifically: ${categoryConstraint}

TIMING (optional, use only where it genuinely fits): ${getSeasonalContext()} If this timing is genuinely relevant to this specific category, feel free to lean into it for one of the ideas. Do NOT force a seasonal angle onto a category where it doesn't naturally fit (e.g., closet-gym ideas don't need weather-based framing just because it's summer) — most ideas should still just be good ideas regardless of season.

Voice: warm, second-person, practical, no false "I tested this" claims. Respond ONLY with a JSON array, nothing else — no markdown fences, no commentary.`;

  const userPrompt = `Category: ${categoryName}

Ideas already covered in this category (do NOT propose anything that duplicates these, even semantically — same product, same trick, same angle counts as a duplicate):
${existingKeywords.map((k) => `- ${k}`).join('\n')}

Recent research on what's out there for this category:
${researchNotes}

Propose up to ${maxPerCategory} new single-idea topics. Each must be narrow enough for a 2-3 paragraph page (one setup, not a list). Return a JSON array like:
[{"keyword": "A Magnetic Strip Mount for Light Resistance Bands", "rationale": "one sentence why this is distinct and viable"}]`;

  const parsed = await askGroqForJSON(apiKey, { systemPrompt, userPrompt, temperature: 0.8, maxTokens: 1024 });

  if (!Array.isArray(parsed)) {
    throw new Error('Groq output was not a JSON array');
  }

  return parsed.filter((c) => c && typeof c.keyword === 'string' && c.keyword.trim().length > 0);
}
