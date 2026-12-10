// Viability Checker — Agent 2 of 7
//
// Exists because of a specific real mistake: "closet corner gym" was approved
// despite zero real search demand, while "closet gym" (a similar-sounding
// phrase) had real demand. A narrow, on-topic-sounding phrase is not proof
// anyone searches for it — this agent exists to catch that per idea, not to
// assume it.
//
// For each 'proposed' topic:
//  1. Derive a short, natural search phrase with a plain text rule (no LLM
//     call — this used to cost a whole Groq call per topic for something a
//     few lines of JS can do for free, which was half of why this agent was
//     blowing through Groq's free-tier tokens-per-minute cap).
//  2. Best-effort: check Google's autocomplete endpoint for that phrase.
//     Never trusted alone, never allowed to block the pipeline if it fails.
//  3. Exact-phrase web search (Exa/Tavily) for the full candidate title, to
//     gauge whether it's already saturated with strong existing content.
//  4. Groq makes the final call: viable | rejected_no_volume | rejected_saturated.
//     This is now the ONLY Groq call per topic.

import { STATUS } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON } from '../lib/groq.js';
import { logRun } from '../lib/log.js';
import { getAutocompleteSuggestions } from '../lib/autocomplete.js';

// Common filler words that don't help a search-phrase signal — stripped out
// rather than sent to an LLM to figure out.
const STOPWORDS = new Set([
  'a', 'an', 'the', 'for', 'with', 'that', 'into', 'of', 'to', 'on', 'in',
  'inside', 'under', 'over', 'at', 'and', 'or', 'is', 'are', 'your', 'this',
  'these', 'without', 'even', 'not', 'use', 'via',
]);

function deriveSeedPhrase(keyword) {
  const words = keyword
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOPWORDS.has(w));
  return words.slice(0, 5).join(' ') || keyword.toLowerCase();
}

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
      const verdict = await checkOne(env, topic);
      summary.push({ id: topic.id, keyword: topic.keyword, verdict: verdict.status, reason: verdict.reason });
      await logRun(env, 'viability_checker', topic.id, 'ok', `${verdict.status}: ${verdict.reason}`);
    } catch (err) {
      summary.push({ id: topic.id, keyword: topic.keyword, error: err.message });
      await logRun(env, 'viability_checker', topic.id, 'error', err.message);
    }
    // Spread calls out across the minute instead of bursting them — Groq's
    // free-tier TPM cap is shared across every call this agent makes.
    await sleep(2000);
  }

  return summary;
}

async function checkOne(env, topic) {
  // Step 1 — a short, natural search phrase for the autocomplete check (no LLM)
  const seed = deriveSeedPhrase(topic.keyword);

  // Step 2 — best-effort autocomplete signal; never throws past this call
  const autocomplete = await getAutocompleteSuggestions(seed);

  // Step 3 — exact-phrase saturation check
  const { results, provider } = await webSearch(env, `"${topic.keyword}"`, 8);
  const resultLines = results.length
    ? results
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`)
        .join('\n')
    : '(no results found for the exact phrase)';

  const autocompleteLine = autocomplete.blocked
    ? 'endpoint blocked/unavailable — treat as no signal, not as evidence of low demand'
    : autocomplete.suggestions.length
    ? autocomplete.suggestions.join(', ')
    : 'endpoint reachable but returned nothing';

  // Step 4 — final judgment
  const systemPrompt = `You are the Viability Checker for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. Decide whether a candidate topic is worth writing a page for.

Reject as "rejected_no_volume" if real people plausibly never search for this, even if it sounds like reasonable content — judge whether this is a natural thing someone would type into Pinterest or Google, not just whether it's grammatically fine or on-topic. Weigh the autocomplete evidence if present, but treat a blocked/empty autocomplete result as neutral, not as proof of low demand — that endpoint is unofficial and sometimes unavailable.

Reject as "rejected_saturated" if the exact-phrase search results are already dominated by several strong, highly relevant, well-established pages covering this precise idea — a new page would struggle to be found.

Otherwise mark "viable".

A known past mistake to avoid repeating: a topic called "closet corner gym" was approved despite having zero real search demand, while "closet gym" (a similar-sounding phrase) had real demand. A narrow, on-topic-sounding phrase is not automatically something people search for.

Respond ONLY with JSON: {"status": "viable" | "rejected_no_volume" | "rejected_saturated", "reason": "one sentence"}`;

  const userPrompt = `Candidate topic: "${topic.keyword}"
Category: ${topic.category_slug}
Likely real search phrasing used for the demand check: "${seed}"

Autocomplete suggestions for that phrasing: ${autocompleteLine}

Exact-phrase search results for the full candidate topic (search provider: ${provider}):
${resultLines}`;

  const verdict = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt,
    userPrompt,
    temperature: 0.3,
    maxTokens: 300,
  });

  const allowed = [STATUS.VIABLE, STATUS.REJECTED_NO_VOLUME, STATUS.REJECTED_SATURATED];
  const status = allowed.includes(verdict.status) ? verdict.status : STATUS.VIABLE;
  const reason = typeof verdict.reason === 'string' ? verdict.reason : '(no reason given)';

  await env.DB
    .prepare(`UPDATE topics SET status = ?, rejection_reason = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(status, status === STATUS.VIABLE ? null : reason, topic.id)
    .run();

  return { status, reason };
}
