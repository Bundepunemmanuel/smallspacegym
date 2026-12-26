// Viability Checker — Agent 2 of 7 (Apartment Paws)
// Balanced round-robin across validated pet boards so all 5 boards publish evenly.
// Persists grounding_json into D1 and fails closed to NEEDS_MANUAL_CHECK.

import { STATUS, CATEGORY_CONSTRAINTS } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { logRun } from '../lib/log.js';
import { getAutocompleteSuggestions } from '../lib/autocomplete.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runViabilityChecker(env, { maxPerRun = 2 } = {}) {
  // Prioritize boards with fewer viable/published items so all 5 stay balanced
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.keyword
       FROM topics t
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1
       ORDER BY (
         SELECT COUNT(*) FROM published_pages pp WHERE pp.board_slug = c.board_slug
       ) ASC,
       CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
       t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.PROPOSED, maxPerRun)
    .all();

  const summary = [];

  for (const topic of pending || []) {
    try {
      const result = await checkOne(env, topic);
      summary.push({
        id: topic.id,
        keyword: topic.keyword,
        search_concept: result.searchConcept,
        autocomplete: result.autocompleteInfo,
        reality_evidence: result.realityEvidence,
        saturation_evidence: result.saturationEvidence,
        verdict: result.status,
        reason: result.reason,
      });
      await logRun(env, 'viability_checker', topic.id, 'ok', `${result.status}: ${result.reason}`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'viability_checker', err.message);
      summary.push({ id: topic.id, keyword: topic.keyword, error: err.message, stuck });
      await logRun(env, 'viability_checker', topic.id, 'error', err.message);
    }
    await sleep(2500);
  }

  return summary;
}

function toEvidence(results, limit = 4) {
  return results.slice(0, limit).map((r) => ({
    title: r.title || r.url,
    url: r.url,
    snippet: (r.highlight || '').slice(0, 220),
  }));
}

async function checkOne(env, topic) {
  const conceptResult = requirePlainObject(
    await askGroqForJSON(env.GROQ_API_KEY, {
      systemPrompt: `From a specific pet problem-solver page idea, extract TWO search phrases:
1. "search_concept" — short, natural phrase an apartment dog or cat owner types into Pinterest/Google (2-5 words, lowercase, no branding).
2. "product_search_query" — plain phrase used to confirm this type of pet product or setup genuinely exists for sale.
Respond ONLY with JSON: {"search_concept": "...", "product_search_query": "..."}`,
      userPrompt: `Topic: "${topic.keyword}"\nCategory: ${topic.category_slug}`,
      temperature: 0.2,
      maxTokens: 300,
    }),
    'Viability concept extraction'
  );

  const searchConcept = typeof conceptResult.search_concept === 'string' && conceptResult.search_concept.trim()
    ? conceptResult.search_concept.trim()
    : topic.keyword;
  const productSearchQuery = typeof conceptResult.product_search_query === 'string' && conceptResult.product_search_query.trim()
    ? conceptResult.product_search_query.trim()
    : topic.keyword;

  const autocomplete = await getAutocompleteSuggestions(searchConcept);
  const autocompleteInfo = autocomplete.blocked
    ? { status: 'blocked_or_unavailable', suggestions: [] }
    : autocomplete.suggestions.length
    ? { status: 'found', suggestions: autocomplete.suggestions }
    : { status: 'reachable_but_empty', suggestions: [] };
  const autocompleteLine =
    autocompleteInfo.status === 'blocked_or_unavailable'
      ? 'endpoint blocked/unavailable — treat as NEUTRAL'
      : autocompleteInfo.status === 'found'
      ? autocompleteInfo.suggestions.join(', ')
      : 'endpoint reachable but returned nothing for this concept';

  const { results: realityResults, provider: realityProvider } = await webSearch(env, productSearchQuery, 6);

  if (!realityResults.length) {
    const reason = `Reality search returned 0 results for "${productSearchQuery}" (${realityProvider}) — flagged for manual check.`;
    await env.DB
      .prepare(`UPDATE topics SET status = ?, rejection_reason = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(STATUS.NEEDS_MANUAL_CHECK, reason, topic.id)
      .run();
    await enqueueForReview(env, topic.id);
    return {
      status: STATUS.NEEDS_MANUAL_CHECK,
      reason,
      searchConcept,
      autocompleteInfo,
      realityEvidence: [],
      saturationEvidence: [],
    };
  }

  const realityLines = realityResults
    .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
    .join('\n');

  const { results: saturationResults, provider: saturationProvider } = await webSearch(env, `"${topic.keyword}"`, 8);
  const saturationLines = saturationResults.length
    ? saturationResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
        .join('\n')
    : '(no results found for the exact full-title phrase)';

  const categoryConstraint = CATEGORY_CONSTRAINTS[topic.category_slug] || '';

  const systemPrompt = `You are the Viability Checker for Apartment Paws, a Pinterest affiliate site about practical, renter-safe dog and cat fixes for small apartments.

Check in THIS order. The first one that fails decides the verdict:
STEP A — CATEGORY FIT: ${categoryConstraint}. Reject as "rejected_off_category" if it does not genuinely fit.
STEP B — REALITY: Use PRODUCT SEARCH results. Reject as "rejected_not_real" if this product/setup does not genuinely exist or makes unsafe/medical cure claims.
STEP C — DEMAND: Use autocomplete evidence. Reject as "rejected_no_volume" only if clearly dead (blocked/empty is neutral).
STEP D — SATURATION: Use EXACT-TITLE results. Reject as "rejected_saturated" only if dominated by strong pages with this exact title/angle.

Otherwise mark "viable". If genuinely ambiguous, mark "needs_manual_check".
Respond ONLY with JSON: {"status": "viable" | "needs_manual_check" | "rejected_off_category" | "rejected_not_real" | "rejected_no_volume" | "rejected_saturated", "reason": "one sentence naming which step decided it and why"}`;

  const userPrompt = `Candidate title: "${topic.keyword}"
Category: ${topic.category_slug}

--- STEP B (reality) — "${productSearchQuery}" (${realityProvider}) ---
${realityLines}

--- STEP C (demand) — "${searchConcept}" ---
Autocomplete: ${autocompleteLine}

--- STEP D (saturation) — exact title (${saturationProvider}) ---
${saturationLines}`;

  const verdict = requirePlainObject(
    await askGroqForJSON(env.GROQ_API_KEY, {
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      maxTokens: 500,
    }),
    'Viability verdict'
  );

  const allowed = [
    STATUS.VIABLE,
    STATUS.NEEDS_MANUAL_CHECK,
    STATUS.REJECTED_OFF_CATEGORY,
    STATUS.REJECTED_NOT_REAL,
    STATUS.REJECTED_NO_VOLUME,
    STATUS.REJECTED_SATURATED,
  ];
  const status = allowed.includes(verdict.status) ? verdict.status : STATUS.NEEDS_MANUAL_CHECK;
  const reason = typeof verdict.reason === 'string' && verdict.reason.trim()
    ? verdict.reason.trim()
    : 'Malformed or empty verdict — routed to manual check';

  const realityEvidence = toEvidence(realityResults, 4);
  const saturationEvidence = toEvidence(saturationResults, 3);
  const groundingPayload = JSON.stringify({
    search_concept: searchConcept,
    product_search_query: productSearchQuery,
    reality_provider: realityProvider,
    reality: realityEvidence,
    saturation: saturationEvidence,
  });

  await env.DB
    .prepare(
      `UPDATE topics
       SET status = ?, rejection_reason = ?, grounding_json = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(status, status === STATUS.VIABLE ? null : reason, groundingPayload, topic.id)
    .run();

  if (status === STATUS.NEEDS_MANUAL_CHECK) {
    await enqueueForReview(env, topic.id);
  }

  return { status, reason, searchConcept, autocompleteInfo, realityEvidence, saturationEvidence };
}
