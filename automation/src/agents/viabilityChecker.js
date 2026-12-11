// Viability Checker — Agent 2 of 7
//
// Exists because of a specific real mistake: "closet corner gym" was approved
// despite zero real search demand, while "closet gym" (a similar-sounding
// phrase) had real demand. A narrow, on-topic-sounding phrase is not proof
// anyone searches for it — this agent exists to catch that per idea, not to
// assume it.
//
// IMPORTANT distinction this version fixes: the full candidate title (e.g.
// "Tension-Mounted Closet Pull-Up Bar with Integrated Weight Rack") is a page
// title, not a search query — nobody types that verbatim into Pinterest,
// regardless of whether the underlying idea is good. Checking demand against
// the full title was quietly penalizing specific, novel executions for the
// unrelated fact that nobody searches elaborate titles verbatim.
//
// Fixed approach — two separate questions, checked separately:
//  1. DEMAND: does the underlying problem/solution a person has in mind (the
//     "search concept", distilled by Groq — e.g. "no drill pull up bar")
//     show real signs of being searched? Checked via best-effort autocomplete
//     on that short concept, not the full title.
//  2. SATURATION: is this specific, full-title execution already covered by
//     several strong existing pages? Checked via exact-phrase web search on
//     the full title — this part was always measuring the right thing.
//
// Both the distilled concept and the raw autocomplete result are returned in
// the summary (not just folded silently into the verdict), so it's possible
// to actually see whether autocomplete is returning real data or being
// blocked — that visibility didn't exist before this version.

import { STATUS, CATEGORY_CONSTRAINTS } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON } from '../lib/groq.js';
import { logRun } from '../lib/log.js';
import { getAutocompleteSuggestions } from '../lib/autocomplete.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runViabilityChecker(env, { batchSize = 6 } = {}) {
  const { results: pending } = await env.DB
    .prepare(`SELECT id, category_slug, keyword FROM topics WHERE status = ? ORDER BY id ASC LIMIT ?`)
    .bind(STATUS.PROPOSED, batchSize)
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await checkOne(env, topic);
      summary.push({
        id: topic.id,
        keyword: topic.keyword,
        search_concept: result.searchConcept,
        autocomplete: result.autocompleteInfo,
        verdict: result.status,
        reason: result.reason,
      });
      await logRun(env, 'viability_checker', topic.id, 'ok', `${result.status}: ${result.reason}`);
    } catch (err) {
      summary.push({ id: topic.id, keyword: topic.keyword, error: err.message });
      await logRun(env, 'viability_checker', topic.id, 'error', err.message);
    }
    // Spread calls across the minute — Groq's free-tier TPM cap is shared
    // across every call this agent makes.
    await sleep(2500);
  }

  return summary;
}

async function checkOne(env, topic) {
  // Step 1 — distill the underlying search concept (needs real judgment,
  // worth the Groq call: this is the crux of the fix, not a place to cut
  // corners with a rule-based shortcut like the old seed-phrase step was).
  const conceptResult = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt: `You separate a specific page-title idea into two things: the SPECIFIC creative execution (often novel and specific — nobody searches this verbatim, and that's fine, it's what makes the idea distinct) versus the UNDERLYING PROBLEM OR SOLUTION a real person actually has in mind, which is what they'd type into Pinterest or Google search. Extract only the second thing: a short, natural, lowercase search phrase, 2-5 words, no branding. Respond ONLY with JSON: {"search_concept": "..."}`,
    userPrompt: `Topic: "${topic.keyword}"\nCategory: ${topic.category_slug}`,
    temperature: 0.3,
    maxTokens: 150,
  });
  const searchConcept = typeof conceptResult.search_concept === 'string' && conceptResult.search_concept.trim()
    ? conceptResult.search_concept.trim()
    : topic.keyword;

  // Step 2 — best-effort autocomplete signal for the DISTILLED CONCEPT, not
  // the full title. Never allowed to throw past this call.
  const autocomplete = await getAutocompleteSuggestions(searchConcept);
  const autocompleteInfo = autocomplete.blocked
    ? { status: 'blocked_or_unavailable', suggestions: [] }
    : autocomplete.suggestions.length
    ? { status: 'found', suggestions: autocomplete.suggestions }
    : { status: 'reachable_but_empty', suggestions: [] };

  // Step 3 — exact-phrase search for the FULL TITLE, for saturation only
  const { results, provider } = await webSearch(env, `"${topic.keyword}"`, 8);
  const resultLines = results.length
    ? results
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
        .join('\n')
    : '(no results found for the exact full-title phrase)';

  const autocompleteLine =
    autocompleteInfo.status === 'blocked_or_unavailable'
      ? 'endpoint blocked/unavailable — treat as NEUTRAL, not as evidence of low demand'
      : autocompleteInfo.status === 'found'
      ? autocompleteInfo.suggestions.join(', ')
      : 'endpoint reachable but returned nothing for this concept';

  // Step 4 — final judgment: category fit and reality checked FIRST (either
  // one fails it regardless of demand/saturation), then demand, then saturation.
  const categoryConstraint = CATEGORY_CONSTRAINTS[topic.category_slug] || '';

  const systemPrompt = `You are the Viability Checker for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. This is a BACKSTOP — Topic Scout is instructed not to propose fabricated or off-category ideas, but it sometimes finds a new way around that instruction, so you check independently rather than assuming it already got this right.

Check things in THIS order. The first one that fails decides the verdict — do not keep checking after a rejection.

STEP A — CATEGORY FIT: this category's defining constraint is: ${categoryConstraint}
Reject as "rejected_off_category" if the topic doesn't genuinely match that specific constraint, even if it's a perfectly real, good idea for a DIFFERENT category (e.g. a freestanding leg press is real and fine, but doesn't belong under a no-drill MOUNTING category since nothing about it involves mounting anything).

STEP B — REALITY: using the exact-phrase search results below as evidence, reject as "rejected_not_real" if this specific setup, as described, does not correspond to something genuinely manufactured, sold, or done this way in real life — this includes an accessory/base/modification bolted onto equipment in a way that contradicts how it actually works (e.g. a weighted base on an ab wheel — a base would stop it rolling, this isn't a real product), a surface-grip mount (adhesive/magnetic/suction/velcro) holding something that bears real bodyweight or dynamic load, or any other invented combination with no real-world counterpart. Genuine retailer, manufacturer, or community results describing this SPECIFIC combination are evidence it's real; sparse, irrelevant, or only-tangentially-related results are evidence it probably isn't.

STEP C — DEMAND: only if it passed A and B, judge the underlying SEARCH CONCEPT (not the full elaborate title) using the autocomplete evidence for that concept. Reject as "rejected_no_volume" if the underlying concept shows no real demand — but treat a blocked/empty autocomplete result as neutral, not as proof of low demand. Do NOT reject just because the full elaborate title itself was never searched verbatim — nobody searches full page titles, that's expected and not a sign of low demand.

STEP D — SATURATION: only if it passed A, B, and C, judge whether the exact-title search results are already dominated by several strong, highly relevant, well-established pages covering this precise execution. Reject as "rejected_saturated" if so.

Otherwise mark "viable".

A known past mistake to avoid repeating: a topic called "closet corner gym" was approved despite having zero real demand for that underlying concept, while "closet gym" (the real underlying concept) had real demand. Judge the underlying concept's demand correctly in Step C — don't penalize specificity in execution, and don't let a thin/plausible-sounding concept slide through either.

Respond ONLY with JSON: {"status": "viable" | "rejected_off_category" | "rejected_not_real" | "rejected_no_volume" | "rejected_saturated", "reason": "one sentence naming which step failed and why"}`;

  const userPrompt = `Full candidate title: "${topic.keyword}"
Category: ${topic.category_slug} (constraint: ${categoryConstraint})

Distilled search concept (what a real person would actually type): "${searchConcept}"
Autocomplete evidence for that concept: ${autocompleteLine}

Exact-phrase search results for the FULL TITLE (search provider: ${provider}) — use for reality check (Step B) and saturation (Step D):
${resultLines}`;

  const verdict = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt,
    userPrompt,
    temperature: 0.3,
    maxTokens: 400,
  });

  const allowed = [
    STATUS.VIABLE,
    STATUS.REJECTED_OFF_CATEGORY,
    STATUS.REJECTED_NOT_REAL,
    STATUS.REJECTED_NO_VOLUME,
    STATUS.REJECTED_SATURATED,
  ];
  const status = allowed.includes(verdict.status) ? verdict.status : STATUS.VIABLE;
  const reason = typeof verdict.reason === 'string' ? verdict.reason : '(no reason given)';

  await env.DB
    .prepare(`UPDATE topics SET status = ?, rejection_reason = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(status, status === STATUS.VIABLE ? null : reason, topic.id)
    .run();

  return { status, reason, searchConcept, autocompleteInfo };
}
