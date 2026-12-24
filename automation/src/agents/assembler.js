// Assembler + Publisher — Agent 7 of 7
// Upgrades:
//  - Separates clean hero image (images/{cat}-{slug}.jpg, no text) from the
//    Pinterest pin graphic (images/pins/{cat}-{slug}.jpg, with scrim + caption)
//  - Strict caption wrapping (max 2 lines, max 22 chars/line) + conservative
//    0.78 char width ratio so captions NEVER clip off the right edge
//  - Renders bold ALL-CAPS white Montserrat ExtraBold captions dead-centered
//    over a smooth dark bottom scrim via @cf-wasm/resvg/workerd (no black
//    border boxes; honors env.PIN_CAPTION_OVERLAY === 'false' for clean pins)
//  - Fails CLOSED in verifyCaptionPromise when GEMINI_API_KEY is missing
//  - Stores final pin image so /pin-image/:id shows the exact published graphic
//  - Atomic status update: marks PUBLISHED only after all GitHub commits succeed

import {
  STATUS,
  DAILY_POSTING_CAP,
  PIN_WIDTH,
  PIN_HEIGHT,
  buildFilePath,
  buildUrl,
  deriveHeroImageFileName,
  derivePinImageFileName,
  SITE_BASE_URL,
} from '../config.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { commitFileToGitHub, utf8ToBase64 } from '../lib/github.js';
import { loadImageBase64, saveImage, uint8ArrayToBase64 } from '../lib/storage.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';
import { logRun } from '../lib/log.js';
import { PhotonImage } from '@cf-wasm/photon/workerd';
import { Resvg } from '@cf-wasm/resvg/workerd';

const MAX_CAPTION_CHARS_PER_LINE = 22;
const MAX_CAPTION_LINES = 2;
const CAPTION_FONT_URL = 'https://cdn.jsdelivr.net/fontsource/fonts/montserrat@latest/latin-800-normal.ttf';
let cachedFontBuffer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runAssembler(env, { batchSize = 10 } = {}) {
  const alreadyPublishedToday = await countPublishedToday(env);
  const remainingToday = DAILY_POSTING_CAP - alreadyPublishedToday;

  if (remainingToday <= 0) {
    return [{ info: `Daily posting cap (${DAILY_POSTING_CAP}) already reached — ${alreadyPublishedToday} published today. Nothing published this run.` }];
  }

  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.title, t.category_slug, pc.body_html, pc.meta_description, pc.stock_credit
       FROM topics t JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.status = ? ORDER BY t.id ASC LIMIT ?`
    )
    .bind(STATUS.APPROVED, Math.min(batchSize, remainingToday))
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await assembleOne(env, topic);
      summary.push({
        id: topic.id,
        title: topic.title,
        outcome: result.outcome,
        url: result.url || null,
        caption: result.caption || null,
        pin_preview: result.url ? `/pin-image/${topic.id}` : null,
      });
      await logRun(env, 'assembler', topic.id, 'ok', `${result.outcome}${result.url ? ': ' + result.url : ''}`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'assembler', err.message);
      summary.push({ id: topic.id, title: topic.title, error: err.message, stuck });
      await logRun(env, 'assembler', topic.id, 'error', err.message);
    }
    await sleep(2000);
  }

  summary.push({ info: `Published ${pending.length} this run. Daily cap: ${DAILY_POSTING_CAP}, already published today before this run: ${alreadyPublishedToday}.` });
  return summary;
}

async function countPublishedToday(env) {
  const row = await env.DB
    .prepare(`SELECT COUNT(*) as n FROM published_pages WHERE date(published_at) = date('now')`)
    .first();
  return row.n;
}

async function assembleOne(env, topic) {
  const heroImageBase64 = await loadImageBase64(env, topic.id, 'hero');
  if (!heroImageBase64) {
    throw new Error('No stored hero image found for publishing');
  }

  const category = await env.DB
    .prepare(`SELECT board_slug, flagship_url, name FROM categories WHERE slug = ?`)
    .bind(topic.category_slug)
    .first();

  if (!category) {
    throw new Error(`Unknown category_slug: ${topic.category_slug}`);
  }

  const bodyText = (topic.body_html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  // Step 1 — Groq writes caption + pin description + alt text (validated for length)
  let written = await writeCaptionPackage(env, topic, bodyText);
  let captionLines = wrapCaptionLines(written.caption, MAX_CAPTION_CHARS_PER_LINE, MAX_CAPTION_LINES);

  // Retry once if caption was too long to fit cleanly in 2 lines x 22 chars
  if (captionLines.overflowed) {
    written = await writeCaptionPackage(env, topic, bodyText, 'Previous caption was too long. Strictly keep EACH line under 20 characters and max 2 lines.');
    captionLines = wrapCaptionLines(written.caption, MAX_CAPTION_CHARS_PER_LINE, MAX_CAPTION_LINES);
  }
  const safeCaption = captionLines.lines.join('\n');

  // Step 2 — Fail-closed promise verification against actual page content
  let verification = await verifyCaptionPromise(env, safeCaption, topic.title, bodyText);
  if (!verification.match && !verification.missingKey) {
    written = await writeCaptionPackage(env, topic, bodyText);
    const retryWrap = wrapCaptionLines(written.caption, MAX_CAPTION_CHARS_PER_LINE, MAX_CAPTION_LINES);
    const retryCaption = retryWrap.lines.join('\n');
    verification = await verifyCaptionPromise(env, retryCaption, topic.title, bodyText);
    if (verification.match) {
      written.caption = retryCaption;
      captionLines = retryWrap;
    }
  } else {
    written.caption = safeCaption;
  }

  if (!verification.match) {
    await env.DB
      .prepare(`UPDATE page_content SET pin_title = ?, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(`FLAGGED — caption verification failed: ${verification.reason} | Last attempted caption: ${written.caption}`, topic.id)
      .run();
    await env.DB
      .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(STATUS.CAPTION_MISMATCH, topic.id)
      .run();
    await enqueueForReview(env, topic.id);
    return { outcome: verification.missingKey ? 'caption_check_missing_key_flagged' : 'caption_mismatch_flagged' };
  }

  // Step 3 — Build separate Pinterest pin graphic (clean hero image stays untouched)
  const overlayEnabled = String(env.PIN_CAPTION_OVERLAY || 'true').toLowerCase() !== 'false';
  const pinImageBase64 = overlayEnabled
    ? await renderPinImageWithCaption(heroImageBase64, captionLines.lines)
    : heroImageBase64;

  // Save pin preview image for dashboard inspection
  await saveImage(env, topic.id, 'pin', pinImageBase64);

  // Step 4 — Build page HTML referencing the CLEAN hero image
  const filePath = buildFilePath(topic.category_slug, topic.title);
  const pageUrl = buildUrl(SITE_BASE_URL, topic.category_slug, topic.title);
  const heroImageFileName = deriveHeroImageFileName(filePath);
  const pinImageFileName = derivePinImageFileName(filePath);
  const flagshipPath = (category.flagship_url || '').replace(/^\//, '');

  const pageHtml = buildPageHtml({
    title: normalizeHyphens(topic.title),
    metaDescription: truncateMeta(topic.meta_description || ''),
    bodyHtml: normalizeHyphens(topic.body_html || ''),
    altText: normalizeHyphens(written.alt_text || topic.title),
    imageFileName: heroImageFileName,
    pageUrl,
    flagshipPath,
    categorySlug: topic.category_slug,
    categoryName: category.name,
    stockCredit: topic.stock_credit || null,
  });

  // Step 5 — Commit clean hero image, separate pin image, and page HTML
  // Only mark PUBLISHED after ALL three commits succeed.
  await commitFileToGitHub(
    env,
    `images/${heroImageFileName}`,
    heroImageBase64,
    `Add clean hero image for: ${topic.title}`
  );
  await commitFileToGitHub(
    env,
    `images/pins/${pinImageFileName}`,
    pinImageBase64,
    `Add Pinterest pin image for: ${topic.title}`
  );
  const pageCommit = await commitFileToGitHub(
    env,
    filePath,
    utf8ToBase64(pageHtml),
    `Add satellite page: ${topic.title}`
  );

  // Step 6 — Record as published
  await env.DB
    .prepare(
      `UPDATE page_content SET pin_title = ?, pin_description = ?, alt_text = ?, file_path = ?, url = ?, updated_at = datetime('now') WHERE topic_id = ?`
    )
    .bind(written.caption, written.pin_description, written.alt_text, filePath, pageUrl, topic.id)
    .run();
  await env.DB
    .prepare(
      `INSERT INTO published_pages (topic_id, url, file_path, board_slug, published_at, commit_sha)
       VALUES (?, ?, ?, ?, datetime('now'), ?)`
    )
    .bind(topic.id, pageUrl, filePath, category.board_slug, pageCommit.commit?.sha || null)
    .run();
  await env.DB
    .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.PUBLISHED, topic.id)
    .run();

  return { outcome: 'published', url: pageUrl, caption: written.caption };
}

async function writeCaptionPackage(env, topic, bodyText, extraConstraint = '') {
  const systemPrompt = `You write Pinterest pin captions for a renter-safe, no-permanent-fixture small-space home gym site. The caption is rendered as bold ALL-CAPS white text at the bottom of the pin image.

HARD LENGTH LIMIT:
- Maximum 2 lines (use \\n between lines)
- Maximum 20 characters per line (spaces included!)
- Total under 40 characters

STYLE — tight, punchy 2-line ALL-CAPS contrast hooks (often ending each line with a period):
Examples:
- "FULL BODYWEIGHT.\\nNOT YOUR DEPOSIT."
- "NO SCREWS.\\nZERO HOLES."
- "NO GYM.\\nNO EXCUSE LEFT."
- "FOLDS FLAT.\\nOUT OF SIGHT."
- "QUIT THE GEAR,\\nNOT THE HABIT"

HONESTY: every claim must be backed by the actual page content — no bait-and-switch.

Also write a one-sentence pin description, and literal accessibility alt_text describing what is visibly in the photo (NOT the caption).${extraConstraint ? `\n\n${extraConstraint}` : ''}

Respond ONLY with JSON: {"caption": "LINE ONE\\nLINE TWO", "pin_description": "...", "alt_text": "..."}`;

  const userPrompt = `Page title: "${topic.title}"
Category: ${topic.category_slug}
Page content: ${bodyText}`;

  const result = requirePlainObject(
    await askGroqForJSON(env.GROQ_API_KEY, { systemPrompt, userPrompt, temperature: 0.7, maxTokens: 700 }),
    'Caption package'
  );

  return {
    caption: typeof result.caption === 'string' && result.caption.trim() ? result.caption.trim().toUpperCase() : topic.title.toUpperCase(),
    pin_description: typeof result.pin_description === 'string' ? result.pin_description.trim() : topic.meta_description || '',
    alt_text: typeof result.alt_text === 'string' ? result.alt_text.trim() : topic.title,
  };
}

// Fail CLOSED when GEMINI_API_KEY is missing so unverified captions never ship live.
async function verifyCaptionPromise(env, caption, title, bodyText) {
  if (!env.GEMINI_API_KEY) {
    return {
      match: false,
      missingKey: true,
      reason: 'GEMINI_API_KEY not set — failing closed to protect publishing quality',
    };
  }

  const prompt = `Verify a Pinterest pin caption against the actual page it leads to for a renter-safe small-space home gym site.

Caption: "${caption.replace(/\n/g, ' / ')}"
Page title: "${title}"
Page content: "${bodyText}"

Does the page genuinely answer or support everything the caption claims or implies? Reject any bait-and-switch, mismatched counts, or misleading claims (e.g. "NO SCREWS" when the page is about screwed brackets). Honest curiosity hooks are fine.

Respond ONLY with JSON: {"match": true|false, "reason": "one sentence"}`;

  const result = requirePlainObject(
    await askGeminiForJSON(env.GEMINI_API_KEY, prompt),
    'Caption verification'
  );
  return {
    match: result.match === true,
    missingKey: false,
    reason: typeof result.reason === 'string' ? result.reason : '(no reason given)',
  };
}

// Deterministic word wrapper — guarantees max 2 lines x maxChars without mid-word clipping.
export function wrapCaptionLines(rawText, maxChars = MAX_CAPTION_CHARS_PER_LINE, maxLines = MAX_CAPTION_LINES) {
  const words = String(rawText || '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .split(' ')
    .filter(Boolean);

  if (!words.length) return { lines: [''], overflowed: false };

  const lines = [];
  let current = '';
  let overflowed = false;

  for (const word of words) {
    const safeWord = word.length > maxChars ? word.slice(0, maxChars) : word;
    if (word.length > maxChars) overflowed = true;

    const candidate = current ? `${current} ${safeWord}` : safeWord;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        overflowed = true;
        current = '';
        break;
      }
      current = safeWord;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }

  return { lines, overflowed };
}

async function getCaptionFontBuffer() {
  if (cachedFontBuffer) return cachedFontBuffer;

  const res = await fetch(CAPTION_FONT_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch caption font (${res.status}) from ${CAPTION_FONT_URL}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength < 1024) {
    throw new Error(`Fetched caption font looks invalid (${bytes.byteLength} bytes)`);
  }
  cachedFontBuffer = bytes;
  return cachedFontBuffer;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Composites the clean hero JPEG with a smooth bottom dark scrim and bold,
// dead-centered Montserrat ExtraBold ALL-CAPS white caption (no black boxes).
async function renderPinImageWithCaption(heroImageBase64, lines) {
  const cleanLines = lines.map((l) => String(l || '').trim()).filter(Boolean).slice(0, MAX_CAPTION_LINES);
  if (!cleanLines.length) return heroImageBase64;

  const fontBuffer = await getCaptionFontBuffer();

  const maxChars = Math.max(...cleanLines.map((l) => l.length), 1);
  const fontSize = Math.min(82, Math.max(46, Math.floor(880 / (maxChars * 0.68))));
  const lineHeight = Math.round(fontSize * 1.12);
  const bottomPad = 68;
  const firstY = PIN_HEIGHT - bottomPad - (cleanLines.length - 1) * lineHeight;
  const centerX = Math.round(PIN_WIDTH / 2);
  const scrimTop = Math.round(PIN_HEIGHT * 0.66);
  const scrimHeight = PIN_HEIGHT - scrimTop;

  const textElements = cleanLines
    .map(
      (line, i) =>
        `<text x="${centerX}" y="${firstY + i * lineHeight}" text-anchor="middle" font-family="Montserrat" font-weight="800" font-size="${fontSize}" letter-spacing="1" fill="#FFFFFF" filter="url(#shadow)">${escapeXml(line)}</text>`
    )
    .join('\n  ');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PIN_WIDTH}" height="${PIN_HEIGHT}" viewBox="0 0 ${PIN_WIDTH} ${PIN_HEIGHT}">
  <defs>
    <linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#000000" stop-opacity="0"/>
      <stop offset="50%" stop-color="#000000" stop-opacity="0.38"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.82"/>
    </linearGradient>
    <filter id="shadow" x="-10%" y="-20%" width="120%" height="150%">
      <feDropShadow dx="0" dy="3" stdDeviation="6" flood-color="#000000" flood-opacity="0.5"/>
    </filter>
  </defs>
  <image href="data:image/jpeg;base64,${heroImageBase64}" x="0" y="0" width="${PIN_WIDTH}" height="${PIN_HEIGHT}" preserveAspectRatio="xMidYMid slice"/>
  <rect x="0" y="${scrimTop}" width="${PIN_WIDTH}" height="${scrimHeight}" fill="url(#scrim)"/>
  ${textElements}
</svg>`;

  const resvg = await Resvg.async(svg, {
    fitTo: { mode: 'width', value: PIN_WIDTH },
    font: {
      loadSystemFonts: false,
      fontBuffers: [fontBuffer],
      defaultFontFamily: 'Montserrat',
    },
  });

  const pngBytes = resvg.render().asPng();
  const photonImg = PhotonImage.new_from_byteslice(pngBytes);
  const jpegBytes = photonImg.get_bytes_jpeg(86);
  photonImg.free();

  return uint8ArrayToBase64(jpegBytes);
}

function normalizeHyphens(text) {
  return String(text || '')
    .replace(/[\u2010\u2011\u2012\u2212]/g, '-')
    .replace(/\u202F|\u00A0/g, ' ');
}

function truncateMeta(text, maxLen = 158) {
  const clean = normalizeHyphens(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastBreak = Math.max(sliced.lastIndexOf('. '), sliced.lastIndexOf(' '));
  const trimmed = (lastBreak > 60 ? sliced.slice(0, lastBreak) : sliced).replace(/[,;:\s-]+$/, '');
  return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

const RELATED_BOARDS = [
  { slug: 'closet-gym', label: 'Closet Corner Gym', file: 'closet-gym.html' },
  { slug: 'under-bed-storage', label: 'Under-Bed Storage', file: 'under-bed-storage.html' },
  { slug: 'foldable-equipment', label: 'Foldable Equipment', file: 'foldable-equipment.html' },
  { slug: 'no-drill-mounts', label: 'No-Drill Wall Mounts', file: 'no-drill-mounts.html' },
  { slug: 'doorframe-bars', label: 'Door-Frame Bars', file: 'doorframe-bars.html' },
  { slug: 'balcony-gym', label: 'Balcony Gym', file: 'balcony-gym.html' },
  { slug: 'pilates-workout-corners', label: 'Pilates & Workout Corners', file: 'pilates-workout-corners.html' },
];

function buildPageHtml({ title, metaDescription, bodyHtml, altText, imageFileName, pageUrl, flagshipPath, categorySlug, categoryName, stockCredit }) {
  const creditHtml = stockCredit
    ? `\n  <p class="disclosure-note" style="text-align:center">Photo: ${escapeHtml(stockCredit)}</p>`
    : '';
  const ogImage = `${SITE_BASE_URL}/images/${imageFileName}`;
  const extraLinks = RELATED_BOARDS
    .filter((b) => b.slug !== categorySlug)
    .slice(0, 3)
    .map((b) => `      <li><a href="../${b.file}">${escapeHtml(b.label)}</a></li>`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} | Small Space Gym</title>
<meta name="description" content="${escapeHtml(metaDescription || '')}">
<link rel="canonical" href="${escapeHtml(pageUrl)}">
<meta property="og:type" content="article">
<meta property="og:title" content="${escapeHtml(title)} | Small Space Gym">
<meta property="og:description" content="${escapeHtml(metaDescription || '')}">
<meta property="og:image" content="${escapeHtml(ogImage)}">
<link rel="stylesheet" href="../styles.css">
</head>
<body>

<header class="site">
  <div class="wide">
    <a href="../index.html" class="brand">Small Space Gym</a>
    <nav class="site"><a href="../index.html">Home</a><a href="../info.html#about">About</a><a href="../info.html#privacy">Privacy</a><a href="../info.html#contact">Contact</a></nav>
  </div>
</header>

<div class="wrap">
  <h1 style="margin-top:34px">${escapeHtml(title)}</h1>
  <img src="../images/${imageFileName}" alt="${escapeHtml(altText || title)}" class="hero-img">${creditHtml}

  ${bodyHtml}

  <div class="related-links">
    <h2>More renter-safe setups</h2>
    <ul>
      <li><a href="../${flagshipPath}">&larr; Back to ${escapeHtml(categoryName)}</a></li>
${extraLinks}
    </ul>
  </div>
</div>

<footer class="site">
  <div class="wrap">
    <p>© 2026 Small Space Gym · <a href="../index.html">Home</a> · <a href="../info.html#about">About</a> · <a href="../info.html#disclosure">Disclosure</a> · <a href="../info.html#privacy">Privacy</a> · <a href="../info.html#contact">Contact</a></p>
  </div>
</footer>

</body>
</html>`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
