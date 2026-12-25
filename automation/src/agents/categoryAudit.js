// Category Audit — one-time task from the handoff doc, not part of the
// daily 7-agent pipeline.
//
// FIXED: this agent originally made the exact mistake Viability Checker was
// already rebuilt to avoid — checking demand against an overly-specific,
// multi-word phrase that nobody actually types into autocomplete, even when
// real demand exists for the broader underlying term. "small backyard patio
// gym setup" returns nothing; "backyard gym" returns a full page of real
// suggestions. Same split as Viability Checker now applies here:
//  - DEMAND checked against the broad core term (what autocomplete can
//    actually answer).
//  - SATURATION checked against the narrower renter-safe/small-space phrase
//    (this part was always fine — saturation genuinely needs the specific
//    angle, since that's the question: is THIS angle already covered).

import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON } from '../lib/groq.js';
import { getAutocompleteSuggestions } from '../lib/autocomplete.js';
import { logRun } from '../lib/log.js';

const AUDIT_CATEGORIES = [
  { slug: 'garage-gym', name: 'Garage Gym', coreTerm: 'garage gym', nichePhrase: 'small garage gym apartment renter setup' },
  { slug: 'basement-gym', name: 'Basement Gym', coreTerm: 'basement gym', nichePhrase: 'basement home gym small space renter' },
  { slug: 'backyard-patio-gym', name: 'Backyard/Patio Gym', coreTerm: 'backyard gym', nichePhrase: 'small backyard patio gym renter setup' },
];

export async function runCategoryAudit(env) {
  const summary = [];

  for (const cat of AUDIT_CATEGORIES) {
    try {
      const result = await auditOne(env, cat);
      summary.push({ category: cat.slug, core_term: cat.coreTerm, niche_phrase: cat.nichePhrase, ...result });
      await logRun(env, 'category_audit', null, 'ok', `${cat.slug}: ${result.verdict} — ${result.reason}`);
    } catch (err) {
      summary.push({ category: cat.slug, error: err.message });
      await logRun(env, 'category_audit', null, 'error', err.message);
    }
  }

  return summary;
}

async function auditOne(env, cat) {
  // DEMAND — broad core term, the only kind of phrase autocomplete can
  // meaningfully answer.
  const autocomplete = await getAutocompleteSuggestions(cat.coreTerm);
  const autocompleteLine = autocomplete.blocked
    ? 'endpoint blocked/unavailable — treat as neutral'
    : autocomplete.suggestions.length
    ? autocomplete.suggestions.join(', ')
    : 'reachable but returned nothing';

  // SATURATION — the specific renter-safe/small-space angle.
  const { results, provider } = await webSearch(env, cat.nichePhrase, 8);
  const resultLines = results.length
    ? results.map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 180)}`).join('\n')
    : '(no results)';

  const systemPrompt = `You are auditing whether a NEW content category is worth expanding into for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups (it currently covers: closet gym, under-bed storage, balcony gym, no-drill wall mounts, foldable equipment, doorframe bars — all specifically for renters in small spaces, not homeowners with full rooms to dedicate).

You are given TWO separate things — judge them separately:
1. Autocomplete evidence for the BROAD core term (e.g. "backyard gym"). This phrase is intentionally broad, since narrow multi-word phrases never show autocomplete evidence regardless of whether real demand exists for the niche — judge general demand/interest in this space from the broad term, and specifically look for any suggestions hinting at small-space, apartment, renter, or similar modifiers as a sign the niche angle already has visible interest.
2. Search results for the NARROWER renter-safe/small-space angle specifically. Use this only to judge whether that specific angle is already saturated with strong dedicated content — not to judge general demand.

Decide if "${cat.name}" is worth adding for the apartment-renter small-space angle specifically — NOT generic homeowner spaces with a private two-car garage or full basement to convert (most apartment renters lack private garages/basements, so unless there is strong evidence of a dedicated small-space renter niche AND it avoids permanent hardware, say "not_yet").

Respond ONLY with JSON: {"verdict": "validated" | "not_yet", "reason": "two or three sentences"}`;

  const userPrompt = `Category: ${cat.name}
Broad core term (demand check): "${cat.coreTerm}"
Autocomplete evidence: ${autocompleteLine}

Narrow renter-safe angle (saturation check): "${cat.nichePhrase}"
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

  await env.DB
    .prepare(`UPDATE categories SET validated = ? WHERE slug = ?`)
    .bind(status === 'validated' ? 1 : 0, cat.slug)
    .run();

  return {
    verdict: status,
    reason,
    autocomplete: autocomplete.blocked ? 'blocked' : autocomplete.suggestions.length ? autocomplete.suggestions.join(', ') : 'empty',
  };
}
