// Assembler + Publisher — Agent 7 of 7
// Upgrades:
//  - Separates clean hero image (images/{cat}-{slug}.jpg, no text) from the
//    Pinterest pin graphic (images/pins/{cat}-{slug}.jpg, with scrim + caption)
//  - Strict caption wrapping (max 2 lines, max 22 chars/line) + conservative
//    0.78 char width ratio so captions NEVER clip off the right edge
//  - Draws a smooth dark bottom scrim gradient on the RGBA buffer so text is
//    legible instead of harsh stickers over bright walls (and honors
//    env.PIN_CAPTION_OVERLAY === 'false' to publish clean photo-only pins)
//  - Fails CLOSED in verifyCaptionPromise when GEMINI_API_KEY is missing
//  - Stores final pin image so /pin-image/:id shows the exact published graphic
//  - Atomic status update: marks PUBLISHED only after all GitHub commits succeed

import {
  STATUS,
  DAILY_POSTING_CAP,
  buildFilePath,
  buildUrl,
  deriveHeroImageFileName,
  derivePinImageFileName,
  SITE_BASE_URL,
} from '../config.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { commitFileToGitHub, utf8ToBase64 } from '../lib/github.js';
import { loadImageBase64, saveImage, base64ToUint8Array, uint8ArrayToBase64 } from '../lib/storage.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';
import { logRun } from '../lib/log.js';
import { PhotonImage, draw_text_with_border } from '@cf-wasm/photon/workerd';

const MAX_CAPTION_CHARS_PER_LINE = 22;
const MAX_CAPTION_LINES = 2;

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
      `SELECT t.id, t.title, t.category_slug, pc.body_html, pc.meta_description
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
    ? drawCaptionOnPinImage(heroImageBase64, captionLines.lines)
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
    title: topic.title,
    metaDescription: topic.meta_description,
    bodyHtml: topic.body_html,
    altText: written.alt_text,
    imageFileName: heroImageFileName,
    flagshipPath,
    categoryName: category.name,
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

OPEN LOOP, HONEST: create curiosity answered by the actual page — never closed-loop spoilers, never bait-and-switch.
Examples: "WHAT HOLDS THAT UP?" / "UNDER THE COAT ROD" / "NO DRILL. NO MARKS."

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

// Draws a smooth dark translucent gradient scrim across the bottom of the pin
// so white caption text is crisp and readable instead of floating black stickers.
function applyBottomScrim(image, scrimHeightRatio = 0.28, maxAlpha = 0.78) {
  const width = image.get_width();
  const height = image.get_height();
  const pixels = image.get_raw_pixels(); // RGBA Uint8Array
  const startY = Math.floor(height * (1 - scrimHeightRatio));
  const span = Math.max(1, height - startY);

  for (let y = startY; y < height; y++) {
    const t = (y - startY) / span;
    // Ease-in curve so the transition disappears softly into the photo
    const alpha = t * t * maxAlpha;
    const inv = 1 - alpha;
    const rTint = 16 * alpha;
    const gTint = 16 * alpha;
    const bTint = 14 * alpha;

    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = rowOffset + x * 4;
      pixels[i] = Math.round(pixels[i] * inv + rTint);
      pixels[i + 1] = Math.round(pixels[i + 1] * inv + gTint);
      pixels[i + 2] = Math.round(pixels[i + 2] * inv + bTint);
    }
  }

  return new PhotonImage(pixels, width, height);
}

function drawCaptionOnPinImage(imageBase64, lines) {
  const inputBytes = base64ToUint8Array(imageBase64);
  const rawImage = PhotonImage.new_from_byteslice(inputBytes);
  const image = applyBottomScrim(rawImage, 0.28, 0.82);
  rawImage.free();

  const imgWidth = image.get_width();
  const imgHeight = image.get_height();

  const cleanLines = lines.filter((l) => l.trim().length > 0).slice(0, MAX_CAPTION_LINES);
  const margin = Math.round(imgWidth * 0.08);
  const maxTextWidth = imgWidth - margin * 2;
  const charWidthRatio = 0.78; // deliberately conservative for bold ALL-CAPS Photon glyphs
  const maxFontSize = Math.round(imgWidth * 0.068);
  const minFontSize = Math.round(imgWidth * 0.032);

  let fontSize = maxFontSize;
  for (const line of cleanLines) {
    const needed = Math.floor(maxTextWidth / Math.max(1, line.length * charWidthRatio));
    fontSize = Math.min(fontSize, needed);
  }
  fontSize = Math.max(fontSize, minFontSize);

  const lineHeight = Math.round(fontSize * 1.85);
  const totalHeight = cleanLines.length * lineHeight;
  const startY = imgHeight - totalHeight - Math.round(imgHeight * 0.055);

  cleanLines.forEach((line, i) => {
    const estWidth = line.length * fontSize * charWidthRatio;
    const x = Math.max(margin, Math.round((imgWidth - estWidth) / 2));
    const y = Math.round(startY + i * lineHeight);
    draw_text_with_border(image, line, x, y, fontSize);
  });

  const outputBytes = image.get_bytes_jpeg(85);
  image.free();
  return uint8ArrayToBase64(outputBytes);
}

function buildPageHtml({ title, metaDescription, bodyHtml, altText, imageFileName, flagshipPath, categoryName }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} | Small Space Gym</title>
<meta name="description" content="${escapeHtml(metaDescription || '')}">
<link rel="stylesheet" href="../styles.css">
</head>
<body>

<header class="site">
  <div class="wide">
    <a href="../index.html" class="brand">Small Space Gym</a>
    <nav class="site"><a href="../index.html">Home</a><a href="../info.html#about">About</a></nav>
  </div>
</header>

<div class="wrap">
  <h1 style="margin-top:34px">${escapeHtml(title)}</h1>
  <img src="../images/${imageFileName}" alt="${escapeHtml(altText || title)}" class="hero-img">

  ${bodyHtml}

  <p><a href="../${flagshipPath}">&larr; Back to ${escapeHtml(categoryName)}</a></p>
</div>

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
