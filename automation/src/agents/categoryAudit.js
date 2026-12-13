// Category Audit — one-time task from the handoff doc, not part of the
// daily 7-agent pipeline.
//
// "The same per-keyword viability audit run on the original 6 topics...
// has not yet been done for garage/basement/backyard long-tails. Do this
// before the Viability Checker agent is scoped to include these categories
// as 'validated.'"
//
// Reuses the exact same mechanism Viability Checker already uses — real
// web search for saturation, autocomplete for demand — just pointed at the
// CATEGORY itself rather than an individual topic idea, and explicitly
// checking the renter-safe/small-space angle rather than generic
// garage/basement gym content aimed at homeowners with full garages, which
// is a much more saturated, different audience.

import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON } from '../lib/groq.js';
import { getAutocompleteSuggestions } from '../lib/autocomplete.js';
import { logRun } from '../lib/log.js';

const AUDIT_CATEGORIES = [
  { slug: 'garage-gym', name: 'Garage Gym', auditPhrase: 'small garage gym apartment renter' },
  { slug: 'basement-gym', name: 'Basement Gym', auditPhrase: 'basement home gym small space' },
  { slug: 'backyard-patio-gym', name: 'Backyard/Patio Gym', auditPhrase: 'small backyard patio gym setup' },
];

export async function runCategoryAudit(env) {
  const summary = [];

  for (const cat of AUDIT_CATEGORIES) {
    try {
      const result = await auditOne(env, cat);
      summary.push({ category: cat.slug, audit_phrase: cat.auditPhrase, ...result });
      await logRun(env, 'category_audit', null, 'ok', `${cat.slug}: ${result.verdict} — ${result.reason}`);
    } catch (err) {
      summary.push({ category: cat.slug, error: err.message });
      await logRun(env, 'category_audit', null, 'error', err.message);
    }
  }

  return summary;
}

async function auditOne(env, cat) {
  const autocomplete = await getAutocompleteSuggestions(cat.auditPhrase);
  const autocompleteLine = autocomplete.blocked
    ? 'endpoint blocked/unavailable — treat as neutral'
    : autocomplete.suggestions.length
    ? autocomplete.suggestions.join(', ')
    : 'reachable but returned nothing';

  const { results, provider } = await webSearch(env, cat.auditPhrase, 8);
  const resultLines = results.length
    ? results.map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`).join('\n')
    : '(no results)';

  const systemPrompt = `You are auditing whether a NEW content category is worth expanding into for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups (it currently covers: closet gym, under-bed storage, balcony gym, no-drill wall mounts, foldable equipment, doorframe bars — all specifically for renters in small spaces, not homeowners with full rooms to dedicate).

Decide if "${cat.name}" is worth adding, specifically for the SAME renter-safe/small-space angle — not generic garage/basement gym content aimed at homeowners with a full garage to convert, which is a much more common, saturated, and differently-targeted category. Judge:
1. DEMAND — does the autocomplete evidence show people actually search for small-space/renter-angle versions of this, not just generic "garage gym" content?
2. SATURATION — are the search results already dominated by strong existing content on this specific angle, or is there real room?

Respond ONLY with JSON: {"verdict": "validated" | "not_yet", "reason": "two or three sentences"}`;

  const userPrompt = `Category: ${cat.name}
Audit phrase: "${cat.auditPhrase}"

Autocomplete evidence: ${autocompleteLine}

Search results (provider: ${provider}):
${resultLines}`;

  const verdict = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt,
    userPrompt,
    temperature: 0.3,
    maxTokens: 600,
  });

  const status = verdict.verdict === 'validated' ? 'validated' : 'not_yet';
  const reason = typeof verdict.reason === 'string' ? verdict.reason : '(no reason given)';

  if (status === 'validated') {
    await env.DB.prepare(`UPDATE categories SET validated = 1 WHERE slug = ?`).bind(cat.slug).run();
  }

  return {
    verdict: status,
    reason,
    autocomplete: autocomplete.blocked ? 'blocked' : autocomplete.suggestions.length ? autocomplete.suggestions.join(', ') : 'empty',
  };
}
