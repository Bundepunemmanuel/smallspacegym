// Writer — Agent 3 of 7
// Upgrades:
//  - Reuses saved grounding_json from Viability Checker (fresh search only if empty)
//  - Outputs a dedicated literal visual_spec (exact object shape, material, mount
//    point, surroundings) so Image Generator never guesses from blog fluff
//  - Picks an optional reference_image_url from saved grounding results
//  - Enforces style & no-numbers rules in code (regex post-check + 1 retry)

import { STATUS, STOCK_ONLY_CATEGORIES } from '../config.js';
import { webSearch, domainOf } from '../lib/search.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { logRun } from '../lib/log.js';
import { recordTopicError } from '../lib/usage.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

const TITLE_EXAMPLE_SET = new Set(TITLE_EXAMPLES.map((t) => normalizeHyphens(t).toLowerCase().trim()));
const BANNED_HYPE_RE = /\b(amazing|game[- ]changer|must[- ]have|revolutionary|ultimate|life[- ]changing|insane|incredible|unbelievable)\b/i;
const SPECIFIC_NUMBER_RE = /(\$\s?\d+|\b\d+\s?(lb|lbs|pound|pounds|kg|kgs|inch|inches|in\.|cm|mm|ft|feet|foot|minutes?|mins?|hours?|hrs?|seconds?|secs?)\b)/i;
const CONTRADICTORY_SPEC_RE = /\b(dense,\s*low[- ]density|attic space|bamboo[- ]reinforced aluminum|pull\s+(?:live\s+)?bands?\s+(?:off|from)\s+(?:an?\s+)?adhesive)\b/i;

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
  if (m === 1 || m === 2 || m === 11 || m === 12) {
    return `Upcoming season (~5 weeks ahead: ${monthName}): winter / fresh-start indoor routines. Reflect this only if it fits naturally.`;
  }
  if (m >= 4 && m <= 7) {
    return `Upcoming season (~5 weeks ahead: ${monthName}): warmer weather / lighter routines / balcony-friendly setups. Reflect this only if it fits naturally.`;
  }
  if (m === 8 || m === 9) {
    return `Upcoming season (~5 weeks ahead: ${monthName}): moving season / back-to-routine resets for renters. Reflect this only if it fits naturally.`;
  }
  return `Upcoming season (~5 weeks ahead: ${monthName}): spring/fall transition indoors. Reflect this only if it fits naturally.`;
}

export async function runWriter(env, { maxAiPerRun = 2, maxStockPerRun = 1 } = {}) {
  const stockList = Array.from(STOCK_ONLY_CATEGORIES);
  const placeholders = stockList.map(() => '?').join(',');

  const { results: aiPending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.keyword, t.grounding_json
       FROM topics t
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1 AND t.category_slug NOT IN (${placeholders})
       ORDER BY CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
                CASE WHEN t.source = 'scout' THEN t.id END DESC,
                t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.VIABLE, ...stockList, maxAiPerRun)
    .all();

  const { results: stockPending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.keyword, t.grounding_json
       FROM topics t
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1 AND t.category_slug IN (${placeholders})
       ORDER BY CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
                CASE WHEN t.source = 'scout' THEN t.id END DESC,
                t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.VIABLE, ...stockList, maxStockPerRun)
    .all();

  const pending = [...(aiPending || []), ...(stockPending || [])];

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await writeOne(env, topic);
      summary.push({
        id: topic.id,
        original_keyword: topic.keyword,
        title: result.title,
        visual_spec: result.visualSpec,
        reference_image_url: result.referenceImageUrl,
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

function findStyleIssues(title, paragraphs, { visualSpec = '', categorySlug = '', existingTitles = new Set() } = {}) {
  const issues = [];
  const normTitle = normalizeHyphens(title).toLowerCase().trim();
  if (TITLE_EXAMPLE_SET.has(normTitle)) {
    issues.push(`copied an example title verbatim ("${title}") — invent a distinct title naming this setup`);
  } else if (existingTitles.has(normTitle)) {
    issues.push(`title "${title}" duplicates an existing topic in ${categorySlug} — pick an original title`);
  }

  const allText = `${title}\n${paragraphs.join('\n')}`;
  if (allText.includes('!')) issues.push('contains exclamation mark');
  const hype = allText.match(BANNED_HYPE_RE);
  if (hype) issues.push(`contains banned hype word "${hype[0]}"`);
  const num = allText.match(SPECIFIC_NUMBER_RE);
  if (num) issues.push(`contains specific numeric spec/price "${num[0]}"`);
  const badSpec = allText.match(CONTRADICTORY_SPEC_RE);
  if (badSpec) issues.push(`contains contradictory/unrealistic claim "${badSpec[0]}"`);
  if (paragraphs.length < 3) issues.push('must include at least 3 concrete paragraphs');
  if (/\b(I tried|I tested|in my experience|I bought)\b/i.test(allText)) {
    issues.push('contains false first-person testing claim');
  }

  if (visualSpec && (categorySlug === 'doorframe-bars' || categorySlug === 'no-drill-mounts')) {
    const positiveSpec = String(visualSpec).replace(/\b(?:no|without)\s+(?:visible\s+)?(?:screws?|bolts?|flanges?|wall plates?|brackets?|drilling)\b/gi, '');
    const forbiddenHw = positiveSpec.match(/\b(screws?|flanges?|bolted|wall plates?|drilled)\b/i);
    if (forbiddenHw) {
      issues.push(`visual_spec mentions "${forbiddenHw[0]}" which contradicts no-drill/doorframe rules`);
    }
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
            image: r.image || null,
          })),
          provider: parsed.reality_provider || 'cached',
        };
      }
    } catch {
      // fall through to fresh search
    }
  }
  return webSearch(env, topic.keyword, 5, { includeImages: true });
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

  // First HTTPS image URL found in grounding results (optional reference for FLUX.2)
  const referenceImageUrl = groundingResults.find((r) => typeof r.image === 'string' && r.image.startsWith('https://'))?.image || null;

  const systemPrompt = `You are the Writer for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups.

VOICE — match this exactly:
${VOICE_EXAMPLES.map((p, i) => `Example ${i + 1}: "${p}"`).join('\n\n')}

Short declarative sentences, second person, dry and confident, NO exclamation marks, NO hype words ("amazing", "game-changer", "must-have", "ultimate"), NO false claims of personal testing ("I tried this"), NO specific dollar prices, weight capacities, exact dimensions, or time estimates. Keep gear references generic and unbranded (do NOT name brands like Rogue, Stamina, Peloton, or Bowflex).
Write EXACTLY 3 solid concrete paragraphs covering: (1) how the setup fits into a real apartment, (2) practical mechanics and honest limitations (no invented hybrid materials, no contradictory specs like "dense low-density foam", no assuming regular apartments have exposed attic joists, no mixing tension bars with steel floor flanges or bolted plates), and (3) what renters should check before buying or setting up. Adhesive hooks and lightweight tension rods are for storage ONLY, never for anchoring exercise load. Use plain ASCII hyphens (-), never special Unicode hyphens.
Keep "meta_description" under 155 characters as one complete sentence.

TITLE STYLE — write an original 4-to-7-word title that names THIS specific object or placement (similar cadence to: ${TITLE_EXAMPLES.map((t) => `"${t}"`).join(', ')}). CRITICAL: NEVER copy any of those example titles word-for-word, and NEVER reuse a title already taken in this category.

ALSO REQUIRED — "visual_spec": write a 2-3 sentence LITERAL, plain physical description of what this exact gym product/setup looks like for a photographer:
- Exact silhouette, material, color, and main components
- Precisely how and where it rests or attaches (e.g., "matte-black steel bar wedged horizontally between painted white door jambs with rubber end caps", "low matte-black fabric-lined rolling tray sitting directly beneath a wooden bed frame clearance")
- Keep it 100% factual and concrete, unbranded. NO screws/flanges/wall plates for doorframe-bars or no-drill-mounts, NO decorative props (no water bottles, no towels, no books, no plants), NO blog prose, NO buzzwords.

Respond ONLY with JSON:
{"title": "...", "paragraphs": ["...", "...", "..."], "meta_description": "...", "visual_spec": "..."}`;

  let userPrompt = `Category: ${topic.category_slug}
Raw candidate idea: "${topic.keyword}"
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
        temperature: attempt === 0 ? 0.65 : 0.4,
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
      visualSpec: typeof written.visual_spec === 'string' ? written.visual_spec : '',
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
    ? written.visual_spec.trim()
    : `${topic.keyword} positioned clearly inside a clean, ordinary apartment space, plain unbranded finish.`;

  const bodyText = paragraphs.join(' ');
  const bodyHtml = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n');

  await env.DB
    .prepare(
      `INSERT INTO page_content (topic_id, body_html, meta_description, visual_spec, reference_image_url, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(topic_id) DO UPDATE SET
         body_html = excluded.body_html,
         meta_description = excluded.meta_description,
         visual_spec = excluded.visual_spec,
         reference_image_url = COALESCE(excluded.reference_image_url, page_content.reference_image_url),
         updated_at = datetime('now')`
    )
    .bind(topic.id, bodyHtml, metaDescription, visualSpec, referenceImageUrl)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET title = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(title, STATUS.WRITTEN, topic.id)
    .run();

  return {
    title,
    metaDescription,
    visualSpec,
    referenceImageUrl,
    styleIssues,
    bodyText,
  };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
