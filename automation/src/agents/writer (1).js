// Writer — Agent 3 of 7
//
// Takes a 'viable' topic (Topic Scout's raw keyword, approved by Viability
// Checker) and produces the actual page: a real title (not the raw candidate
// keyword — that's often stylized/elaborate, the title should read like the
// site's real voice), 2-3 short paragraphs, and a meta description.
//
// Two things keep this from drifting into fiction:
//  1. A fresh grounding search runs before writing, and the model is told to
//     NEVER state a specific number (price, weight capacity, dimension, time
//     estimate) even when the evidence contains one — a true number from one
//     product/context can be misleading when reused for a different one (see
//     the "300 lb" grab-bar-vs-pull-up-bar case). This is a deliberate
//     decision to keep Writer's claims qualitative rather than build a
//     separate claims-verification agent — it also matches the real site's
//     established voice, which already avoids hard numbers almost entirely.
//  2. The system prompt includes REAL paragraphs pulled from your actual
//     flagship pages as voice reference, not a description of the voice —
//     actual examples of the short, dry, concrete sentence style already
//     established, so Writer matches it instead of guessing at "warm and
//     practical" in the abstract.

import { STATUS } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON } from '../lib/groq.js';
import { logRun } from '../lib/log.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Real paragraphs from the live flagship pages — used as voice reference,
// not filler. Short, declarative, concrete, dry clincher endings, no hype,
// no exclamation marks, no false "I tested this" claims.
const VOICE_EXAMPLES = [
  "Look at your closet right now. There's probably a few feet of dead space under that hanging rod — more than enough for a hook set, a small dumbbell rack, and a mat standing in the corner. No shelving, no permanent install, nothing your landlord would ever notice. Shut the door and it's gone.",
  "Screw-in bars are everywhere, they're cheap, and they're the worst thing you can put in a rented door frame — four holes you'll be patching before you move out. Tension-mounted bars hold your full body weight with pressure and padded end caps instead, no screws, and come down in seconds when you're done.",
  "A full-size bench probably sounds like a non-starter in your one-bedroom — until it folds down to a few inches and leans against the wall like a spare chair. We judge everything here by its folded footprint as much as its workout, because that's what actually decides whether you'll keep using it.",
  "Sometimes the setup is this simple: a yoga block, a folded towel, and a pair of dumbbells in a bare corner. Nothing fancy, nothing in the way.",
];

const TITLE_EXAMPLES = [
  'A Shelf Doing Double Duty',
  'The Corner Behind the Door',
  'Tension-Mounted, Zero Marks',
  'Folds Flat, Disappears Fast',
  'The One Spec Most Listings Skip',
];

export async function runWriter(env, { batchSize = 6 } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT id, category_slug, keyword FROM topics WHERE status = ? ORDER BY id ASC LIMIT ?`
    )
    .bind(STATUS.VIABLE, batchSize)
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await writeOne(env, topic);
      summary.push({
        id: topic.id,
        original_keyword: topic.keyword,
        title: result.title,
        meta_description: result.metaDescription,
        body_preview: result.bodyText.slice(0, 220) + (result.bodyText.length > 220 ? '…' : ''),
        grounded_sources: result.groundingEvidence,
      });
      await logRun(env, 'writer', topic.id, 'ok', `wrote "${result.title}"`);
    } catch (err) {
      summary.push({ id: topic.id, keyword: topic.keyword, error: err.message });
      await logRun(env, 'writer', topic.id, 'error', err.message);
    }
    await sleep(2000); // same Groq TPM courtesy as the other agents
  }

  return summary;
}

async function writeOne(env, topic) {
  // Grounding search — fresh, not reused from Viability Checker (that
  // evidence isn't persisted), so Writer isn't working from memory of a
  // verdict, it's working from real current evidence of its own.
  const { results: groundingResults, provider } = await webSearch(env, topic.keyword, 5);
  const groundingLines = groundingResults.length
    ? groundingResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 200)}`)
        .join('\n')
    : '(no strong grounding results — write more generally, avoid inventing specifics)';

  const systemPrompt = `You are the Writer for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. You turn a raw topic idea into an actual page.

VOICE — match this exactly, these are real examples from the live site, not a description to paraphrase from:
${VOICE_EXAMPLES.map((p, i) => `Example ${i + 1}: "${p}"`).join('\n\n')}

Notice: short sentences, concrete and specific, second person ("your closet," "you'll be"), dry and confident rather than enthusiastic, no exclamation marks, no hype words (never "amazing," "game-changer," "must-have"), never a false claim of personal testing ("I tried this," "in my experience"), and most paragraphs land on a short, plain clincher sentence.

TITLE STYLE — match this, these are real titles from the live site:
${TITLE_EXAMPLES.map((t) => `"${t}"`).join(', ')}
Notice these are short and often observational rather than a literal product-spec restatement. Do NOT just copy the raw candidate keyword as the title — rewrite it into something that sounds like these examples.

NUMBERS — never state a specific weight capacity, price, exact dimension, or time estimate, even if the grounding evidence contains one. A number that's true for one specific product in one specific context (e.g. a grab bar rated for someone leaning their weight on it) can be misleading when reused for a different use case (e.g. a pull-up bar taking dynamic bodyweight load) — the same mechanism does not guarantee the same number applies. Stay qualitative instead, the same way the real voice examples above do: "holds your full body weight" not "holds 300 lb," "dials to any weight" not "up to 50 lb." This matches your established voice, which already avoids hard numbers almost entirely.

Write 2-3 short paragraphs (roughly matching the length of the voice examples above), one page title, and a meta description (under 160 characters, plain, no clickbait).

Respond ONLY with JSON: {"title": "...", "paragraphs": ["...", "...", "..."], "meta_description": "..."}`;

  const userPrompt = `Category: ${topic.category_slug}
Raw candidate idea: "${topic.keyword}"

Grounding evidence (search provider: ${provider}):
${groundingLines}`;

  const written = await askGroqForJSON(env.GROQ_API_KEY, {
    systemPrompt,
    userPrompt,
    temperature: 0.7,
    maxTokens: 900,
  });

  const title = typeof written.title === 'string' && written.title.trim() ? written.title.trim() : topic.keyword;
  const paragraphs = Array.isArray(written.paragraphs)
    ? written.paragraphs.filter((p) => typeof p === 'string' && p.trim())
    : [];
  if (!paragraphs.length) {
    throw new Error('Groq returned no usable paragraphs');
  }
  const metaDescription = typeof written.meta_description === 'string'
    ? written.meta_description.trim().slice(0, 300)
    : '';

  const bodyText = paragraphs.join(' ');
  const bodyHtml = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n');

  await env.DB
    .prepare(
      `INSERT INTO page_content (topic_id, body_html, meta_description, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(topic_id) DO UPDATE SET
         body_html = excluded.body_html,
         meta_description = excluded.meta_description,
         updated_at = datetime('now')`
    )
    .bind(topic.id, bodyHtml, metaDescription)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET title = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(title, STATUS.WRITTEN, topic.id)
    .run();

  return {
    title,
    metaDescription,
    bodyText,
    groundingEvidence: groundingResults.slice(0, 3).map((r) => ({
      title: r.title || r.url,
      url: r.url,
      snippet: (r.highlight || '').slice(0, 200),
    })),
  };
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
