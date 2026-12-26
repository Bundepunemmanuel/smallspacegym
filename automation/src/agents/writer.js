// Writer — Agent 3 of 7 (Apartment Paws)
// Writes crisp, practical, honest 3-paragraph apartment pet problem-solver guides.
// Enforces unique titles per category (never copies TITLE_EXAMPLES verbatim),
// strips Unicode hyphens, bans hype/prices/brands/medical cure claims.

import { STATUS } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { logRun } from '../lib/log.js';
import { recordTopicError } from '../lib/usage.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const VOICE_EXAMPLES = [
  'An ordinary throw blanket looks neat for ten minutes, then slides straight onto the floor the first time your dog jumps down. A fitted quilted cover built with dense microfiber and silicone backing stays flat instead, catching shedding fur before it works deep into cushion fabric. When laundry day rolls around, the whole layer comes off in seconds.',
  'Older dogs spend most of their indoor hours sleeping, yet the hardest strain on stiff hips happens the instant they step off a bed onto slick oak floors. Pairing a solid orthopedic foam pad with a gripped woven hallway runner gives back paws steady traction on the first two steps. It is a small layout tweak that makes getting up noticeably calmer.',
  'Cloth feeding mats soak up splashed water, trap stale kibble dust, and press dampness directly against sealed rental flooring. Setting glazed ceramic bowls inside a raised-rim silicone tray keeps drips contained on one wipeable edge until you rinse it in the sink.',
];

const TITLE_EXAMPLES = [
  'Quilted Covers That Actually Stay Put',
  'Pairing Support Foam With Gripped Runners',
  'Quiet Scent Work for Afternoon Energy',
  'One Sunny Perch Over Tall Sisal',
  'Lipped Silicone Trays for Wood Floors',
];

const TITLE_EXAMPLE_SET = new Set(TITLE_EXAMPLES.map((t) => normalizeHyphens(t).toLowerCase().trim()));
const BANNED_HYPE_RE = /\b(amazing|game[- ]changer|must[- ]have|revolutionary|ultimate|life[- ]changing|insane|incredible|unbelievable|miracle|guaranteed cure)\b/i;
const SPECIFIC_NUMBER_RE = /(\$\s?\d+|\b\d+\s?(lb|lbs|pound|pounds|kg|kgs|inch|inches|in\.|cm|mm|ft|feet|foot|minutes?|mins?|hours?|hrs?|seconds?|secs?|percent|%)\b)/i;
const MEDICAL_CLAIM_RE = /\b(cures?\s+(?:arthritis|hip dysplasia|anxiety|allergies)|treats?\s+(?:arthritis|disease)|veterinarian[- ]approved cure|replaces?\s+vet)\b/i;
const BRAND_NAME_RE = /\b(Kong|Purina|Litter[- ]?Robot|Chewy|PetSmart|Ruggable|Casper|Orvis|Furminator|Levoit|Dyson|ChomChom)\b/i;

function normalizeHyphens(text) {
  return String(text || '')
    .replace(/[\u2010\u2011\u2012\u2212]/g, '-')
    .replace(/\u202F|\u00A0/g, ' ');
}

function truncateAtWordBoundary(text, maxLen = 158) {
  const clean = normalizeHyphens(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastBreak = Math.max(sliced.lastIndexOf('. '), sliced.lastIndexOf(' '));
  const trimmed = (lastBreak > 60 ? sliced.slice(0, lastBreak) : sliced).replace(/[,;:\s-]+$/, '');
  return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

function getUpcomingSeasonNote() {
  const peak = new Date(Date.now() + 35 * 24 * 60 * 60 * 1000);
  const monthName = peak.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const m = peak.getUTCMonth() + 1;
  if (m === 3 || m === 4 || m === 5 || m === 10) {
    return `Upcoming season (~5 weeks ahead: ${monthName}): peak shedding and transitional indoor/outdoor mess. Mention only if natural.`;
  }
  if (m === 6 || m === 7 || m === 8) {
    return `Upcoming season (~5 weeks ahead: ${monthName}): warm weather, hydration drips, odor control, and sunlit indoor lounging. Mention only if natural.`;
  }
  return `Upcoming season (~5 weeks ahead: ${monthName}): cooler indoor-heavy months, drafts on hardwood floors, and quiet afternoon routines. Mention only if natural.`;
}

export async function runWriter(env, { maxPerRun = 2 } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.keyword, t.grounding_json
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
    .bind(STATUS.VIABLE, maxPerRun)
    .all();

  const summary = [];

  for (const topic of pending || []) {
    try {
      const result = await writeOne(env, topic);
      summary.push({
        id: topic.id,
        original_keyword: topic.keyword,
        title: result.title,
        visual_spec: result.visualSpec,
        style_issues: result.styleIssues,
        meta_description: result.metaDescription,
        body_preview: result.bodyText.slice(0, 220) + (result.bodyText.length > 220 ? '…' : ''),
      });
      await logRun(env, 'writer', topic.id, 'ok', `wrote "${result.title}"`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'writer', err.message);
      summary.push({ id: topic.id, keyword: topic.keyword, error: err.message, stuck });
      await logRun(env, 'writer', topic.id, 'error', err.message);
    }
    await sleep(2000);
  }

  return summary;
}

function findStyleIssues(title, paragraphs, { categorySlug = '', existingTitles = new Set() } = {}) {
  const issues = [];
  const normTitle = normalizeHyphens(title).toLowerCase().trim();
  if (TITLE_EXAMPLE_SET.has(normTitle)) {
    issues.push(`copied example title verbatim ("${title}")`);
  } else if (existingTitles.has(normTitle)) {
    issues.push(`title "${title}" duplicates an existing topic in ${categorySlug}`);
  }

  const allText = `${title}\n${paragraphs.join('\n')}`;
  if (allText.includes('!')) issues.push('contains exclamation mark');
  const hype = allText.match(BANNED_HYPE_RE);
  if (hype) issues.push(`contains banned hype word "${hype[0]}"`);
  const num = allText.match(SPECIFIC_NUMBER_RE);
  if (num) issues.push(`contains specific numeric spec/price "${num[0]}"`);
  const med = allText.match(MEDICAL_CLAIM_RE);
  if (med) issues.push(`contains medical cure claim "${med[0]}"`);
  const brand = allText.match(BRAND_NAME_RE);
  if (brand) issues.push(`contains brand name "${brand[0]}"`);
  if (paragraphs.length < 3) issues.push('must include at least 3 concrete paragraphs');
  if (/\b(I tried|I tested|my dog|my cat|in my experience|I bought)\b/i.test(allText)) {
    issues.push('contains false first-person personal story/testing claim');
  }
  return issues;
}

async function resolveGrounding(env, topic) {
  if (topic.grounding_json) {
    try {
      const parsed = JSON.parse(topic.grounding_json);
      if (Array.isArray(parsed.reality) && parsed.reality.length) {
        return {
          results: parsed.reality.map((r) => ({
            title: r.title,
            url: r.url,
            highlight: r.snippet || '',
          })),
          provider: parsed.reality_provider || 'cached',
        };
      }
    } catch {
      // fall through
    }
  }
  return webSearch(env, topic.keyword, 5);
}

async function writeOne(env, topic) {
  const { results: existingRows } = await env.DB
    .prepare(`SELECT title FROM topics WHERE category_slug = ? AND id != ? AND title IS NOT NULL`)
    .bind(topic.category_slug, topic.id)
    .all();
  const existingTitlesList = Array.from(
    new Set((existingRows || []).map((r) => normalizeHyphens(r.title).trim()).filter(Boolean))
  );
  const existingTitleSet = new Set(existingTitlesList.map((t) => t.toLowerCase()));

  const { results: groundingResults, provider } = await resolveGrounding(env, topic);
  const groundingLines = groundingResults.length
    ? groundingResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} — ${(r.highlight || '').slice(0, 200)}`)
        .join('\n')
    : '(no strong grounding results — keep descriptions honest and general)';

  const systemPrompt = `You are the Writer for Apartment Paws, a practical Pinterest guide site for dog and cat owners living in small apartments and rentals.

VOICE — match this calm, helpful, grounded cadence:
${VOICE_EXAMPLES.map((p, i) => `Example ${i + 1}: "${p}"`).join('\n\n')}

RULES:
- Second person ("your dog", "your cat", "your sofa"), clear declarative sentences, warm and practical.
- NO exclamation marks, NO hype words ("amazing", "game-changer", "must-have", "ultimate", "miracle").
- NO first-person testing claims ("I tried", "my dog", "I bought").
- NO brand names (keep gear generic and unbranded).
- NO specific dollar prices, percentages, exact dimensions, weight ratings, or time estimates.
- NO medical cure claims (support comfort and habits honestly; never claim to cure arthritis, allergies, or anxiety).
- Write EXACTLY 3 solid paragraphs: (1) the apartment problem and how this setup helps daily, (2) practical mechanics and honest limits/safety notes (supervision for heavy chewers, glass cleaning/tug-tests for suction perches, wood-safe backing for rentals), and (3) what buyers should measure or check before ordering.
- Use plain ASCII hyphens (-), never special Unicode hyphens.
- Keep "meta_description" under 155 characters as one complete sentence.

TITLE STYLE — write an original 4-to-7-word title (similar tone to: ${TITLE_EXAMPLES.map((t) => `"${t}"`).join(', ')}). NEVER copy any example title verbatim or reuse a title already taken in this category.

ALSO REQUIRED — "visual_spec": 1-2 short literal sentences naming what real indoor dog or cat photo fits this article best (species, cozy room surface, lighting). Keep it simple and stock-photo searchable (e.g., "A calm golden retriever sleeping on a soft floor bed next to a woven rug in warm daylight." or "A tabby cat resting beside a sunlit apartment window.").

Respond ONLY with JSON:
{"title": "...", "paragraphs": ["...", "...", "..."], "meta_description": "...", "visual_spec": "..."}`;

  let userPrompt = `Category: ${topic.category_slug}
Raw topic idea: "${topic.keyword}"
${getUpcomingSeasonNote()}
${existingTitlesList.length ? `\nTitles ALREADY used in ${topic.category_slug} (DO NOT reuse or imitate):\n${existingTitlesList.slice(-40).map((t) => `- ${t}`).join('\n')}\n` : ''}
Grounding evidence (provider: ${provider}):
${groundingLines}`;

  let written;
  let styleIssues = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    written = requirePlainObject(
      await askGroqForJSON(env.GROQ_API_KEY, {
        systemPrompt,
        userPrompt,
        temperature: attempt === 0 ? 0.62 : 0.35,
        maxTokens: 1000,
      }),
      'Writer'
    );

    const candidateTitle = normalizeHyphens(
      typeof written.title === 'string' && written.title.trim() ? written.title.trim() : topic.keyword
    );
    const candidateParagraphs = Array.isArray(written.paragraphs)
      ? written.paragraphs.filter((p) => typeof p === 'string' && p.trim()).map(normalizeHyphens)
      : [];

    if (!candidateParagraphs.length) {
      throw new Error('Groq returned no usable paragraphs');
    }

    styleIssues = findStyleIssues(candidateTitle, candidateParagraphs, {
      categorySlug: topic.category_slug,
      existingTitles: existingTitleSet,
    });
    if (!styleIssues.length) break;

    userPrompt += `\n\nFIX THESE ISSUES from your previous draft: ${styleIssues.join('; ')}. Rewrite cleanly without them.`;
  }

  const title = normalizeHyphens(
    typeof written.title === 'string' && written.title.trim() ? written.title.trim() : topic.keyword
  );
  const paragraphs = written.paragraphs
    .filter((p) => typeof p === 'string' && p.trim())
    .map(normalizeHyphens);
  const metaDescription = typeof written.meta_description === 'string'
    ? truncateAtWordBoundary(written.meta_description, 158)
    : truncateAtWordBoundary(paragraphs[0] || title, 158);
  const visualSpec = typeof written.visual_spec === 'string' && written.visual_spec.trim()
    ? normalizeHyphens(written.visual_spec.trim())
    : `A calm indoor pet scene matching "${title}" inside a clean, sunlit apartment.`;

  const bodyText = paragraphs.join(' ');
  const bodyHtml = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n');

  await env.DB
    .prepare(
      `INSERT INTO page_content (topic_id, body_html, meta_description, visual_spec, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(topic_id) DO UPDATE SET
         body_html = excluded.body_html,
         meta_description = excluded.meta_description,
         visual_spec = excluded.visual_spec,
         updated_at = datetime('now')`
    )
    .bind(topic.id, bodyHtml, metaDescription, visualSpec)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET title = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(title, STATUS.WRITTEN, topic.id)
    .run();

  return { title, metaDescription, visualSpec, styleIssues, bodyText };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
