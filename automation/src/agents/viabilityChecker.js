// Viability Checker — Agent 2 of 7
// Upgrades:
//  - Persists grounding_json (reality + saturation evidence & image URLs) into D1
//    so Writer and Image Generator reuse real evidence instead of discarding it
//  - Fails closed to STATUS.NEEDS_MANUAL_CHECK (never silently defaults to VIABLE)
//  - Fails closed if reality web search returns zero results
//  - Tracks errors via recordTopicError so repeated failures surface in Review Queue

import { STATUS, STOCK_ONLY_CATEGORIES, CATEGORY_CONSTRAINTS } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { logRun } from '../lib/log.js';
import { getAutocompleteSuggestions } from '../lib/autocomplete.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runViabilityChecker(env, { maxAiPerRun = 2, maxStockPerRun = 1 } = {}) {
  const stockList = Array.from(STOCK_ONLY_CATEGORIES);
  const placeholders = stockList.map(() => '?').join(',');

  const { results: aiPending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.keyword
       FROM topics t
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1 AND t.category_slug NOT IN (${placeholders})
       ORDER BY CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
                CASE WHEN t.source = 'scout' THEN t.id END DESC,
                t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.PROPOSED, ...stockList, maxAiPerRun)
    .all();

  const { results: stockPending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.keyword
       FROM topics t
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1 AND t.category_slug IN (${placeholders})
       ORDER BY CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
                CASE WHEN t.source = 'scout' THEN t.id END DESC,
                t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.PROPOSED, ...stockList, maxStockPerRun)
    .all();

  const pending = [...(aiPending || []), ...(stockPending || [])];

  const summary = [];

  for (const topic of pending) {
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
    image: r.image || null,
  }));
}

async function checkOne(env, topic) {
  // Step 1 — extract demand concept + plain product search query
  const conceptResult = requirePlainObject(
    await askGroqForJSON(env.GROQ_API_KEY, {
      systemPrompt: `From a specific page-title idea, extract TWO different search phrases:
1. "search_concept" — the short, natural phrase a real person would type into Pinterest/Google for the underlying problem (2-5 words, lowercase, no branding).
2. "product_search_query" — a plain, non-stylized phrase someone would use to find whether this SPECIFIC type of product actually exists for sale (e.g. "underbed dumbbell rack with wheels", not the full decorative title).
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

  // Step 2 — best-effort autocomplete signal
  const autocomplete = await getAutocompleteSuggestions(searchConcept);
  const autocompleteInfo = autocomplete.blocked
    ? { status: 'blocked_or_unavailable', suggestions: [] }
    : autocomplete.suggestions.length
    ? { status: 'found', suggestions: autocomplete.suggestions }
    : { status: 'reachable_but_empty', suggestions: [] };
  const autocompleteLine =
    autocompleteInfo.status === 'blocked_or_unavailable'
      ? 'endpoint blocked/unavailable — treat as NEUTRAL, not as evidence of low demand'
      : autocompleteInfo.status === 'found'
      ? autocompleteInfo.suggestions.join(', ')
      : 'endpoint reachable but returned nothing for this concept';

  // Step 3a — REALITY evidence (ask for images so reference URL can be preserved)
  const { results: realityResults, provider: realityProvider } = await webSearch(
    env,
    productSearchQuery,
    6,
    { includeImages: true }
  );

  // Fail closed if reality search returned nothing — do not guess blindly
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

  // Step 3b — SATURATION evidence
  const { results: saturationResults, provider: saturationProvider } = await webSearch(
    env,
    `"${topic.keyword}"`,
    8
  );
  const saturationLines = saturationResults.length
    ? saturationResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
        .join('\n')
    : '(no results found for the exact full-title phrase)';

  // Step 4 — final judgment
  const categoryConstraint = CATEGORY_CONSTRAINTS[topic.category_slug] || '';

  const systemPrompt = `You are the Viability Checker for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups.

Check things in THIS order. The first one that fails decides the verdict:

STEP A — CATEGORY FIT: this category's defining constraint is: ${categoryConstraint}
Reject as "rejected_off_category" if the topic doesn't genuinely match that specific constraint.

STEP B — REALITY: use the PRODUCT SEARCH results (not the exact-title results). Reject as "rejected_not_real" if these results give no indication this type of product/setup genuinely exists.

STEP C — DEMAND: judge the underlying SEARCH CONCEPT using autocomplete evidence. Reject as "rejected_no_volume" only if autocomplete clearly shows no demand (treat blocked/empty as neutral).

STEP D — SATURATION: use the EXACT-TITLE search results. Reject as "rejected_saturated" if already dominated by strong competing pages covering this exact execution.

Otherwise mark "viable". If evidence is genuinely ambiguous, mark "needs_manual_check".

Respond ONLY with JSON: {"status": "viable" | "needs_manual_check" | "rejected_off_category" | "rejected_not_real" | "rejected_no_volume" | "rejected_saturated", "reason": "one sentence naming which step decided it and why"}`;

  const userPrompt = `Full candidate title: "${topic.keyword}"
Category: ${topic.category_slug} (constraint: ${categoryConstraint})

--- STEP B (reality) — product search: "${productSearchQuery}" (provider: ${realityProvider}) ---
${realityLines}

--- STEP C (demand) — distilled concept: "${searchConcept}" ---
Autocomplete: ${autocompleteLine}

--- STEP D (saturation) — exact full-title search (provider: ${saturationProvider}) ---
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
  // Never fail-open to VIABLE on malformed/unknown verdict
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

  return {
    status,
    reason,
    searchConcept,
    autocompleteInfo,
    realityEvidence,
    saturationEvidence,
  };
}
