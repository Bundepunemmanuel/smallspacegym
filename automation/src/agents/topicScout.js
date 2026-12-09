// Topic Scout — Agent 1 of 7
//
// For each VALIDATED category (categories.validated = 1 in D1):
//  1. Pull every keyword already known for that category (flagship ideas +
//     anything already proposed/published) so we never propose a duplicate.
//  2. Research the current landscape via web search (Exa, falling back to
//     Tavily if Exa errors — e.g. credits exhausted).
//  3. Ask Groq to propose a handful of brand-new, narrow, single-idea topics
//     that don't semantically overlap with what's already covered.
//  4. Dedupe once more (normalized string match) and insert as status='proposed'.
//
// Garage/basement/backyard stay untouched here because they're seeded with
// validated = 0 until the keyword viability audit is run — the WHERE clause
// below is the actual enforcement of that rule, not just a comment.

import { STATUS } from '../config.js';

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';

// llama-3.3-70b-versatile and llama-3.1-8b-instant were deprecated and shut
// down by Groq in August 2026. openai/gpt-oss-120b is their recommended
// replacement as of this build — check console.groq.com/docs/models if this
// agent starts erroring with a model-not-found response.
const GROQ_MODEL = 'openai/gpt-oss-120b';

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

// Tries Exa first; falls back to Tavily if Exa errors (e.g. "exceeded your
// credits limit") and a TAVILY_API_KEY secret is set. Returns which provider
// actually served the request so it can be logged.
async function webSearch(env, query, numResults) {
  if (env.EXA_API_KEY) {
    try {
      const results = await searchExa(env.EXA_API_KEY, query, numResults);
      return { results, provider: 'exa' };
    } catch (exaErr) {
      if (!env.TAVILY_API_KEY) throw exaErr;
      // fall through to Tavily below
    }
  }
  if (env.TAVILY_API_KEY) {
    const results = await searchTavily(env.TAVILY_API_KEY, query, numResults);
    return { results, provider: 'tavily' };
  }
  throw new Error('No search provider available — set EXA_API_KEY and/or TAVILY_API_KEY');
}

async function searchExa(apiKey, query, numResults) {
  const res = await fetch(EXA_SEARCH_URL, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      numResults,
      contents: {
        highlights: { query, maxCharacters: 300 },
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Exa search failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return (data.results || []).map((r) => ({
    title: r.title,
    url: r.url,
    highlight: Array.isArray(r.highlights) ? r.highlights.join(' ') : '',
  }));
}

async function searchTavily(apiKey, query, numResults) {
  const res = await fetch(TAVILY_SEARCH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic', // 1 credit/call — keep free-tier usage low
      max_results: numResults,
    }),
  });

  if (!res.ok) {
    throw new Error(`Tavily search failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return (data.results || []).map((r) => ({
    title: r.title,
    url: r.url,
    highlight: (r.content || '').slice(0, 300),
  }));
}

async function proposeCandidates(apiKey, { categoryName, existingKeywords, researchNotes, maxPerCategory }) {
  const systemPrompt = `You are the Topic Scout for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. You propose brand-new, NARROW, single-idea page topics (one specific setup, product use, or trick — not a roundup). Voice: warm, second-person, practical, no false "I tested this" claims. Respond ONLY with a JSON array, nothing else — no markdown fences, no commentary.`;

  const userPrompt = `Category: ${categoryName}

Ideas already covered in this category (do NOT propose anything that duplicates these, even semantically — same product, same trick, same angle counts as a duplicate):
${existingKeywords.map((k) => `- ${k}`).join('\n')}

Recent research on what's out there for this category:
${researchNotes}

Propose up to ${maxPerCategory} new single-idea topics. Each must be narrow enough for a 2-3 paragraph page (one setup, not a list). Return a JSON array like:
[{"keyword": "A Magnetic Strip Mount for Light Resistance Bands", "rationale": "one sentence why this is distinct and viable"}]`;

  const res = await fetch(GROQ_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.8,
      max_tokens: 1024,
    }),
  });

  if (!res.ok) {
    throw new Error(`Groq request failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content || '[]';

  let parsed;
  try {
    parsed = JSON.parse(stripCodeFences(raw));
  } catch (err) {
    throw new Error(`Groq returned non-JSON output: ${raw.slice(0, 200)}`);
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Groq output was not a JSON array');
  }

  return parsed.filter((c) => c && typeof c.keyword === 'string' && c.keyword.trim().length > 0);
}

function stripCodeFences(text) {
  return text.trim().replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/, '').trim();
}

async function logRun(env, agent, topicId, status, message) {
  await env.DB
    .prepare(`INSERT INTO run_log (agent, topic_id, status, message) VALUES (?, ?, ?, ?)`)
    .bind(agent, topicId, status, message)
    .run();
}
