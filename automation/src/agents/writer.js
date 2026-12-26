// Writer — Agent 3 of 7 (Apartment Paws)
// Writes practical, human-toned apartment pet guides with concrete subheadings
// and a 4-point "What to check before buying" checklist.
// Explicitly guards against AI slop phrases, em-dashes, duplicate titles,
// hype, brand names, prices, and medical claims.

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
  'Older dogs spend most of their indoor hours sleeping, yet the hardest moment on stiff hips happens the instant they step off a bed onto slick oak floors. Pairing a solid orthopedic foam pad with a gripped woven hallway runner gives back paws steady traction on the first two steps. It is a small layout tweak that makes getting up noticeably calmer.',
  'Cloth feeding mats soak up splashed water, trap stale kibble dust, and press dampness directly against sealed rental flooring. Setting glazed ceramic bowls inside a raised-rim silicone tray keeps drips contained on one wipeable edge until you rinse it in the sink.',
];

const TITLE_EXAMPLES = [
  'Quilted Covers That Actually Stay Put',
  'Pairing Support Foam With Gripped Runners',
  'Quiet Scent Work for Afternoon Energy',
  'One Sunny Perch Over Tall Sisal',
  'Lipped Silicone Trays for Wood Floors',
];

const TITLE_EXAMPLE_SET = new Set(TITLE_EXAMPLES.map((t) => normalizeProse(t).toLowerCase().trim()));
const BANNED_HYPE_RE = /\b(amazing|game[- ]changer|must[- ]have|revolutionary|ultimate|life[- ]changing|insane|incredible|unbelievable|miracle|guaranteed cure)\b/i;
const BANNED_AI_SLOP_RE = /\b(delve|testament|elevate|seamless(?:ly)?|effortless(?:ly)?|peace of mind|piece of mind|look no further|say goodbye to|transform your|in today'?s|when it comes to|whether you'?re|moreover|furthermore|additionally|ultimately|in conclusion|rest assured|let'?s be honest|here'?s the truth|tailored to|curated|tapestry|fast[- ]paced|at the end of the day|isn'?t just|not just\s+[^.!?\n]{1,35},?\s+it'?s)\b/i;
const SPECIFIC_NUMBER_RE = /(\$\s?\d+|\b\d+\s?(lb|lbs|pound|pounds|kg|kgs|inch|inches|in\.|cm|mm|ft|feet|foot|minutes?|mins?|hours?|hrs?|seconds?|secs?|percent|%)\b)/i;
const MEDICAL_CLAIM_RE = /\b(cures?\s+(?:arthritis|hip dysplasia|anxiety|allergies)|treats?\s+(?:arthritis|disease)|veterinarian[- ]approved cure|replaces?\s+vet)\b/i;
const BRAND_NAME_RE = /\b(Kong|Purina|Litter[- ]?Robot|Chewy|PetSmart|Ruggable|Casper|Orvis|Furminator|Levoit|Dyson|ChomChom)\b/i;

function normalizeProse(text) {
  return String(text || '')
    .replace(/[\u2010\u2011\u2012\u2212]/g, '-')
    .replace(/\u202F|\u00A0/g, ' ')
    .replace(/\s*[\u2014\u2013]\s*/g, ', ')
    .replace(/\s+--\s+/g, ', ')
    .trim();
}

function truncateAtWordBoundary(text, maxLen = 158) {
  const clean = normalizeProse(text).replace(/\s+/g, ' ').trim();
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
        word_count: result.wordCount,
        body_preview: result.bodyText.slice(0, 220) + (result.bodyText.length > 220 ? '…' : ''),
      });
      await logRun(env, 'writer', topic.id, 'ok', `wrote "${result.title}" (${result.wordCount} words)`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'writer', err.message);
      summary.push({ id: topic.id, keyword: topic.keyword, error: err.message, stuck });
      await logRun(env, 'writer', topic.id, 'error', err.message);
    }
    await sleep(2000);
  }

  return summary;
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function findStyleIssues(title, subheading, paragraphs, checklist, { categorySlug = '', existingTitles = new Set() } = {}) {
  const issues = [];
  const normTitle = normalizeProse(title).toLowerCase().trim();
  if (TITLE_EXAMPLE_SET.has(normTitle)) {
    issues.push(`copied example title verbatim ("${title}")`);
  } else if (existingTitles.has(normTitle)) {
    issues.push(`title "${title}" duplicates an existing topic in ${categorySlug}`);
  }

  if (!subheading || countWords(subheading) < 3) {
    issues.push('missing concrete subheading');
  }

  const checklistText = checklist.map((c) => `${c.label}: ${c.detail}`).join('\n');
  const allText = `${title}\n${subheading}\n${paragraphs.join('\n')}\n${checklistText}`;

  if (allText.includes('!')) issues.push('contains exclamation mark');
  if (allText.includes('—') || allText.includes('\u2014')) issues.push('contains em-dash character');
  const hype = allText.match(BANNED_HYPE_RE);
  if (hype) issues.push(`contains banned hype word "${hype[0]}"`);
  const slop = allText.match(BANNED_AI_SLOP_RE);
  if (slop) issues.push(`contains AI cliché phrase "${slop[0]}"`);
  const num = allText.match(SPECIFIC_NUMBER_RE);
  if (num) issues.push(`contains specific numeric spec/price "${num[0]}"`);
  const med = allText.match(MEDICAL_CLAIM_RE);
  if (med) issues.push(`contains medical cure claim "${med[0]}"`);
  const brand = allText.match(BRAND_NAME_RE);
  if (brand) issues.push(`contains brand name "${brand[0]}"`);
  if (paragraphs.length < 3) issues.push('must include 3 concrete paragraphs');
  if (checklist.length < 4) issues.push('must include 4 concrete checklist items');
  if (/\b(I tried|I tested|my dog|my cat|in my experience|I bought)\b/i.test(allText)) {
    issues.push('contains false first-person personal story/testing claim');
  }
  const totalWords = countWords(`${paragraphs.join(' ')} ${checklistText}`);
  if (totalWords < 230) {
    issues.push(`draft too thin (${totalWords} words — write deeper concrete detail)`);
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

function normalizeChecklist(rawChecklist) {
  if (!Array.isArray(rawChecklist)) return [];
  return rawChecklist
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const label = normalizeProse(item.label || '').replace(/[:.]+$/, '');
      const detail = normalizeProse(item.detail || '');
      if (!label || !detail) return null;
      return { label, detail };
    })
    .filter(Boolean)
    .slice(0, 4);
}

async function writeOne(env, topic) {
  const { results: existingRows } = await env.DB
    .prepare(`SELECT title FROM topics WHERE category_slug = ? AND id != ? AND title IS NOT NULL`)
    .bind(topic.category_slug, topic.id)
    .all();
  const existingTitlesList = Array.from(
    new Set((existingRows || []).map((r) => normalizeProse(r.title).trim()).filter(Boolean))
  );
  const existingTitleSet = new Set(existingTitlesList.map((t) => t.toLowerCase()));

  const { results: groundingResults, provider } = await resolveGrounding(env, topic);
  const groundingLines = groundingResults.length
    ? groundingResults
        .map((r, i) => `${i + 1}. [${domainOf(r.url)}] ${r.title} - ${(r.highlight || '').slice(0, 200)}`)
        .join('\n')
    : '(no strong grounding results - keep descriptions honest and general)';

  const systemPrompt = `You are the Writer for Apartment Paws, a plainspoken practical guide site for dog and cat owners in small apartments and rentals.

VOICE - match this direct, tactile, human cadence:
${VOICE_EXAMPLES.map((p, i) => `Example ${i + 1}: "${p}"`).join('\n\n')}

ANTI-SLOP & EDITORIAL RULES (STRICT):
- Write like an observant homeowner, NEVER like an AI summary. Start directly with the real physical apartment friction (hair weaving into upholstery, hind paws slipping on oak, splashed water pooling at baseboards).
- BANNED AI CLICHES: NEVER use "delve", "elevate", "seamless", "effortless", "peace of mind", "look no further", "say goodbye to", "transform your", "when it comes to", "whether you're", "in today's", "moreover", "furthermore", "additionally", "ultimately", "in conclusion", "rest assured", "here's the truth", "not just ... it's ...", "tailored", "curated".
- NEVER use em-dashes (—) or en-dashes (–) anywhere. Use plain commas or periods.
- NO exclamation marks, NO hype ("amazing", "game-changer", "must-have", "ultimate", "miracle").
- NO first-person claims ("I tried", "my dog", "I bought"). Use clear second person ("your dog", "your cat", "your sofa").
- NO brand names, NO specific dollar prices, NO exact measurements/weights/percentages/time numbers.
- NO medical cure claims (support everyday comfort and traction honestly; note veterinary checkups if appropriate without diagnosing).

REQUIRED STRUCTURE (~340-480 words total across paragraphs + checklist):
- "title": original 4-to-7-word title (NEVER copy example titles or reuse a title already in this category).
- "paragraphs": EXACTLY 3 substantial paragraphs:
  1) Opening paragraph: exact everyday problem in an apartment and how the physical setup fixes it.
  2) Second paragraph: materials, failure modes (what breaks on cheap versions), and honest limits or safety notes.
  3) Third paragraph: what to measure, clear floor clearance, or wash/care routine before buying.
- "subheading": one crisp 4-to-7-word plain section heading placed before paragraph 2 (e.g., "Why the underside matters more than the top").
- "checklist": EXACTLY 4 practical buying checks rendered in a "What to check before buying" box. Each item has:
  - "label": 2-4 words naming the physical detail (e.g., "Tight face weave", "Wood-safe rug backing")
  - "detail": 1 solid, specific sentence explaining what to pick and what cheap flaw to avoid.
- "meta_description": one clean sentence under 155 characters.
- "visual_spec": 1-2 short literal sentences naming what real indoor dog or cat photo fits best (species, home surface, daylight).

Respond ONLY with JSON:
{
  "title": "...",
  "paragraphs": ["...", "...", "..."],
  "subheading": "...",
  "checklist": [
    {"label": "...", "detail": "..."},
    {"label": "...", "detail": "..."},
    {"label": "...", "detail": "..."},
    {"label": "...", "detail": "..."}
  ],
  "meta_description": "...",
  "visual_spec": "..."
}`;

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
        temperature: attempt === 0 ? 0.58 : 0.32,
        maxTokens: 1300,
      }),
      'Writer'
    );

    const candidateTitle = normalizeProse(
      typeof written.title === 'string' && written.title.trim() ? written.title.trim() : topic.keyword
    );
    const candidateSubheading = normalizeProse(written.subheading || '');
    const candidateParagraphs = Array.isArray(written.paragraphs)
      ? written.paragraphs.filter((p) => typeof p === 'string' && p.trim()).map(normalizeProse)
      : [];
    const candidateChecklist = normalizeChecklist(written.checklist);

    if (!candidateParagraphs.length) {
      throw new Error('Groq returned no usable paragraphs');
    }

    styleIssues = findStyleIssues(candidateTitle, candidateSubheading, candidateParagraphs, candidateChecklist, {
      categorySlug: topic.category_slug,
      existingTitles: existingTitleSet,
    });
    if (!styleIssues.length) break;

    userPrompt += `\n\nFIX THESE ISSUES from your previous draft: ${styleIssues.join('; ')}. Rewrite cleanly without them.`;
  }

  const title = normalizeProse(
    typeof written.title === 'string' && written.title.trim() ? written.title.trim() : topic.keyword
  );
  const paragraphs = written.paragraphs
    .filter((p) => typeof p === 'string' && p.trim())
    .map(normalizeProse);
  const subheading = normalizeProse(written.subheading || '') || 'What actually separates sturdy setups';
  const checklist = normalizeChecklist(written.checklist);
  const metaDescription = typeof written.meta_description === 'string'
    ? truncateAtWordBoundary(written.meta_description, 158)
    : truncateAtWordBoundary(paragraphs[0] || title, 158);
  const visualSpec = typeof written.visual_spec === 'string' && written.visual_spec.trim()
    ? normalizeProse(written.visual_spec.trim())
    : `A calm indoor pet scene matching "${title}" inside a clean, sunlit apartment.`;

  const bodyParts = [
    `<p>${escapeHtml(paragraphs[0])}</p>`,
    `<h2>${escapeHtml(subheading)}</h2>`,
    ...paragraphs.slice(1).map((p) => `<p>${escapeHtml(p)}</p>`),
  ];

  if (checklist.length) {
    const itemsHtml = checklist
      .map((item) => `        <li><strong>${escapeHtml(item.label)}:</strong> ${escapeHtml(item.detail)}</li>`)
      .join('\n');
    bodyParts.push(
      `    <aside class="tips">\n      <h2>What to check before buying</h2>\n      <ul>\n${itemsHtml}\n      </ul>\n    </aside>`
    );
  }

  const bodyHtml = bodyParts.join('\n\n    ');
  const checklistText = checklist.map((c) => `${c.label}: ${c.detail}`).join(' ');
  const bodyText = `${paragraphs.join(' ')} ${checklistText}`.trim();
  const wordCount = countWords(bodyText);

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

  return { title, metaDescription, visualSpec, styleIssues, bodyText, wordCount };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
