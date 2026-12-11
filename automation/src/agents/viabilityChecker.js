// Viability Checker — Agent 2 of 7
//
// Exists because of a specific real mistake: "closet corner gym" was approved
// despite zero real search demand, while "closet gym" (a similar-sounding
// phrase) had real demand. A narrow, on-topic-sounding phrase is not proof
// anyone searches for it — this agent exists to catch that per idea, not to
// assume it.
//
// Three things get checked SEPARATELY, each against the right kind of
// evidence — mixing these up was the source of every false positive/negative
// so far:
//  A. CATEGORY FIT — does this genuinely match the category's constraint.
//  B. REALITY — does this specific setup actually exist / physically work.
//     Checked via a plain, non-stylized product search (productSearchQuery),
//     NOT the exact decorative title — a real "Underbed Rolling Dumbbell
//     Storage Rack" listing doesn't use Topic Scout's exact wording, so
//     searching the literal title here was producing false "not real"
//     rejections of genuinely real products.
//  C. DEMAND — does the underlying concept show real search interest.
//     Checked via autocomplete on a short distilled concept, not the title.
//  D. SATURATION — is this exact execution already thoroughly covered.
//     This is the ONE check that correctly uses the exact, literal title,
//     because saturation is specifically about whether THIS precise phrasing
//     already has strong competing pages.
//
// The actual evidence behind B and D (real titles/URLs/snippets, not just a
// verdict) is returned in the summary so a person can tap through and check
// it themselves in 10 seconds, rather than having to trust the verdict blind.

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
        reality_evidence: result.realityEvidence,
        saturation_evidence: result.saturationEvidence,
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

function toEvidence(results, limit = 3) {
  return results.slice(0, limit).map((r) => ({
    title: r.title || r.url,
    url: r.url,
    snippet: (r.highlight || '').slice(0, 200),
  }));
}

async function checkOne(env, topic) {
  // Step 1 — distill TWO things in one Groq call: the short demand-check
  // concept, and a plain product-search query for the reality check (not the
  // same thing — the reality query needs to be specific enough to find the
  // actual product type, the demand concept needs to be generic enough to
  // match how people actually search).
  const conceptResult = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt: `From a specific page-title idea, extract TWO different search phrases:
1. "search_concept" — the short, natural phrase a real person would type into Pinterest/Google for the underlying problem (2-5 words, lowercase, no branding).
2. "product_search_query" — a plain, non-stylized phrase someone would use to find whether this SPECIFIC type of product actually exists for sale (e.g. "underbed dumbbell rack with wheels", not the full decorative title). This should be specific enough to distinguish this product type from a generic version, but written the way a real product listing or review would phrase it, not the way a Pinterest page title would.
Respond ONLY with JSON: {"search_concept": "...", "product_search_query": "..."}`,
    userPrompt: `Topic: "${topic.keyword}"\nCategory: ${topic.category_slug}`,
    temperature: 0.3,
    maxTokens: 200,
  });
  const searchConcept = typeof conceptResult.search_concept === 'string' && conceptResult.search_concept.trim()
    ? conceptResult.search_concept.trim()
    : topic.keyword;
  const productSearchQuery = typeof conceptResult.product_search_query === 'string' && conceptResult.product_search_query.trim()
    ? conceptResult.product_search_query.trim()
    : topic.keyword;

  // Step 2 — best-effort autocomplete signal for the DISTILLED CONCEPT.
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

  // Step 3a — REALITY evidence: plain product search, not the exact title.
  const { results: realityResults, provider: realityProvider } = await webSearch(env, productSearchQuery, 6);
  const realityLines = realityResults.length
    ? realityResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
        .join('\n')
    : '(no results found for this product search)';

  // Step 3b — SATURATION evidence: exact-phrase search for the full title.
  const { results: saturationResults, provider: saturationProvider } = await webSearch(env, `"${topic.keyword}"`, 8);
  const saturationLines = saturationResults.length
    ? saturationResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
        .join('\n')
    : '(no results found for the exact full-title phrase)';

  // Step 4 — final judgment, each step judged against its OWN evidence only.
  const categoryConstraint = CATEGORY_CONSTRAINTS[topic.category_slug] || '';

  const systemPrompt = `You are the Viability Checker for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. This is a BACKSTOP — Topic Scout is instructed not to propose fabricated or off-category ideas, but it sometimes finds a new way around that instruction, so you check independently.

Check things in THIS order. The first one that fails decides the verdict — do not keep checking after a rejection. Each step has its OWN evidence — do not use the wrong evidence for a step.

STEP A — CATEGORY FIT: this category's defining constraint is: ${categoryConstraint}
Reject as "rejected_off_category" if the topic doesn't genuinely match that specific constraint, even if it's a real, good idea for a DIFFERENT category.

STEP B — REALITY: use the PRODUCT SEARCH results (not the exact-title results) as evidence. Reject as "rejected_not_real" only if these results give no indication this type of product/setup genuinely exists — e.g. no real retailer, manufacturer, or community results describing anything like this combination. If the product search surfaces genuine listings for this type of product (even if worded differently than the candidate title), treat it as real — a real product being described with different, more creative words is expected and not a sign of fabrication.

STEP C — DEMAND: only if it passed A and B. Judge the underlying SEARCH CONCEPT using the autocomplete evidence for that concept. Reject as "rejected_no_volume" if the underlying concept shows no real demand — treat a blocked/empty autocomplete result as neutral, not as proof of low demand.

STEP D — SATURATION: only if it passed A, B, and C. Use the EXACT-TITLE search results as evidence. Reject as "rejected_saturated" if these are already dominated by several strong, highly relevant, well-established pages covering this precise execution.

Otherwise mark "viable".

A known past mistake: "closet corner gym" was approved despite zero real demand for that underlying concept, while "closet gym" had real demand — judge the underlying concept's demand correctly in Step C. A second known mistake: a real "Underbed Rolling Dumbbell Storage Rack" product was wrongly rejected as not real, because the reality check searched the exact decorative title instead of a plain product search — that's why Step B now uses different evidence than Step D.

Respond ONLY with JSON: {"status": "viable" | "rejected_off_category" | "rejected_not_real" | "rejected_no_volume" | "rejected_saturated", "reason": "one sentence naming which step failed and why"}`;

  const userPrompt = `Full candidate title: "${topic.keyword}"
Category: ${topic.category_slug} (constraint: ${categoryConstraint})

--- Evidence for STEP B (reality) — product search: "${productSearchQuery}" (provider: ${realityProvider}) ---
${realityLines}

--- Evidence for STEP C (demand) — distilled concept: "${searchConcept}" ---
Autocomplete: ${autocompleteLine}

--- Evidence for STEP D (saturation) — exact full-title search (provider: ${saturationProvider}) ---
${saturationLines}`;

  const verdict = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt,
    userPrompt,
    temperature: 0.3,
    maxTokens: 500,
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

  return {
    status,
    reason,
    searchConcept,
    autocompleteInfo,
    realityEvidence: toEvidence(realityResults),
    saturationEvidence: toEvidence(saturationResults),
  };
}
