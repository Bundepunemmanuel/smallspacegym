// Assembler + Publisher — Agent 7 of 7
//
// The only agent that touches the live site. For each 'approved' topic, in
// order, stopping the moment the daily posting cap is reached:
//  1. Groq writes the pin caption (open-loop style — creates curiosity,
//     doesn't fully answer itself, unlike closed-loop captions like "Works
//     in Any Doorway" which give no reason to click through).
//  2. Gemini checks the caption's implied promise against the actual page
//     content — the exact mistake named in the handoff doc ("a title once
//     promised '10 ideas' while linking to a page with only 3"). One retry
//     on mismatch, then flagged to the review queue rather than publishing
//     something misleading.
//  3. Caption gets drawn directly onto a copy of the stored photo via
//     Photon's built-in draw_text_with_border (bordered white text, ships
//     with Roboto — no separate font file needed).
//  4. Real page file built from the actual flagship page structure/styles.
//  5. Commits the page + final pin image to the site repo via GitHub API.
//     Vercel auto-deploys from that push, same as it already does.
//  6. Recorded as published in D1 — this is what the daily cap counts
//     against, and what feed generation will read from later.

import { STATUS, DAILY_POSTING_CAP, CATEGORY_CONSTRAINTS, buildFilePath, buildUrl, SITE_BASE_URL } from '../config.js';
import { askGroqForJSON } from '../lib/groq.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { commitFileToGitHub, utf8ToBase64 } from '../lib/github.js';
import { logRun } from '../lib/log.js';
import { PhotonImage, draw_text_with_border } from '@cf-wasm/photon/workerd';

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
      `SELECT t.id, t.title, t.category_slug, pc.body_html, pc.meta_description, pc.image_base64
       FROM topics t JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.status = ? ORDER BY t.id ASC LIMIT ?`
    )
    .bind(STATUS.APPROVED, Math.min(batchSize, remainingToday))
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await assembleOne(env, topic);
      summary.push({ id: topic.id, title: topic.title, outcome: result.outcome, url: result.url || null, caption: result.caption || null });
      await logRun(env, 'assembler', topic.id, 'ok', `${result.outcome}${result.url ? ': ' + result.url : ''}`);
    } catch (err) {
      summary.push({ id: topic.id, title: topic.title, error: err.message });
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
  const category = await env.DB
    .prepare(`SELECT board_slug, flagship_url, name FROM categories WHERE slug = ?`)
    .bind(topic.category_slug)
    .first();

  const bodyText = (topic.body_html || '').replace(/<[^>]+>/g, ' ').trim();

  // Step 1 — Groq writes caption + alt text + pin description in one call
  let written = await writeCaptionPackage(env, topic, bodyText);

  // Step 2 — Gemini verifies the caption's promise against actual content.
  // One retry on mismatch, then flag to human rather than publish misleading.
  let verification = await verifyCaptionPromise(env, written.caption, topic.title, bodyText);
  if (!verification.match) {
    written = await writeCaptionPackage(env, topic, bodyText);
    verification = await verifyCaptionPromise(env, written.caption, topic.title, bodyText);
  }

  if (!verification.match) {
    await env.DB
      .prepare(`UPDATE page_content SET pin_title = ?, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(`FLAGGED — caption promise mismatch: ${verification.reason} | Last attempted caption: ${written.caption}`, topic.id)
      .run();
    await env.DB
      .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(STATUS.CAPTION_MISMATCH, topic.id)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO review_queue (topic_id, decision, queued_at)
         VALUES (?, 'pending', datetime('now'))
         ON CONFLICT(topic_id) DO UPDATE SET decision = 'pending', queued_at = datetime('now'), decided_at = NULL`
      )
      .bind(topic.id)
      .run();
    return { outcome: 'caption_mismatch_flagged' };
  }

  // Step 3 — draw the verified caption onto a copy of the stored photo
  const pinImageBase64 = drawCaptionOnImage(topic.image_base64, written.caption);

  // Step 4 — build the real page
  const filePath = buildFilePath(topic.category_slug, topic.title);
  const pageUrl = buildUrl(SITE_BASE_URL, topic.category_slug, topic.title);
  const imageFileName = `${topic.category_slug}-${filePath.split('/')[1].replace('.html', '')}.jpg`;
  const flagshipPath = (category.flagship_url || '').replace(/^\//, '');

  const pageHtml = buildPageHtml({
    title: topic.title,
    metaDescription: topic.meta_description,
    bodyHtml: topic.body_html,
    altText: written.alt_text,
    imageFileName,
    flagshipPath,
    categoryName: category.name,
  });

  // Step 5 — commit to the live repo
  const pageCommit = await commitFileToGitHub(
    env,
    filePath,
    utf8ToBase64(pageHtml),
    `Add satellite page: ${topic.title}`
  );
  await commitFileToGitHub(
    env,
    `images/${imageFileName}`,
    pinImageBase64,
    `Add pin image for: ${topic.title}`
  );

  // Step 6 — record as published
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

async function writeCaptionPackage(env, topic, bodyText) {
  const systemPrompt = `You write Pinterest pin captions for a renter-safe, no-permanent-fixture small-space home gym site. The caption is drawn directly ON the photo as bold white text — 1-2 short lines, ALL CAPS.

CRITICAL — open loop, not closed loop: the caption must create curiosity that can only be satisfied by clicking through, NOT fully answer itself.
GOOD (open loop, real examples from this site): "THE ONE SPEC MOST LISTINGS SKIP", "WHAT'S ACTUALLY HOLDING THAT BAR UP", "DOWN THE HALL, UP FOR GRABS"
BAD (closed loop, gives no reason to click — avoid this): "WORKS IN ANY DOORWAY", "30 SECONDS TO INSTALL", "THE HINGE THAT FOLDS IT FLAT"

The caption must still be HONEST — whatever curiosity it creates must be genuinely answered by the actual page content, never a bait-and-switch.

Also write a one-sentence Pinterest pin description, and a plain, literal alt-text description of the photo (for accessibility — describe what's visibly in the image, not the caption).

Keep the caption to 1-2 short lines (use \\n for a line break if two lines), ALL CAPS, dry and confident, matching this site's voice.

Respond ONLY with JSON: {"caption": "LINE ONE\\nLINE TWO", "pin_description": "...", "alt_text": "..."}`;

  const userPrompt = `Page title: "${topic.title}"
Category: ${topic.category_slug}
Page content: ${bodyText}`;

  const result = await askGroqForJSON(env.GROQ_API_KEY, { systemPrompt, userPrompt, temperature: 0.8, maxTokens: 700 });

  return {
    caption: typeof result.caption === 'string' && result.caption.trim() ? result.caption.trim().toUpperCase() : topic.title.toUpperCase(),
    pin_description: typeof result.pin_description === 'string' ? result.pin_description.trim() : topic.meta_description || '',
    alt_text: typeof result.alt_text === 'string' ? result.alt_text.trim() : topic.title,
  };
}

async function verifyCaptionPromise(env, caption, title, bodyText) {
  if (!env.GEMINI_API_KEY) {
    // No Gemini key set — fail open rather than block publishing entirely,
    // but this should be treated as a setup gap, not normal operation.
    return { match: true, reason: 'GEMINI_API_KEY not set — verification skipped' };
  }

  const prompt = `You are verifying a Pinterest pin caption against the actual page it leads to, for a renter-safe small-space home gym site.

Caption drawn on the pin image: "${caption}"
Page title: "${title}"
Page content: "${bodyText}"

Does the page actually deliver on whatever the caption implies or promises? A known past mistake: a page once promised "10 ideas" in its pin while only containing 3 — that is exactly the kind of mismatch to catch. An open-ended or curiosity-driving caption is fine and intended (that is the point) — but whatever specific thing it references or implies must be genuinely true of the page content, not a bait-and-switch.

Respond ONLY with JSON: {"match": true|false, "reason": "one sentence"}`;

  const result = await askGeminiForJSON(env.GEMINI_API_KEY, prompt);
  return {
    match: result.match === true,
    reason: typeof result.reason === 'string' ? result.reason : '(no reason given)',
  };
}

// FIXED: the previous version used one fixed font size regardless of
// caption length, estimating character width at 0.58x font size — too
// optimistic for bold ALL-CAPS text, which runs wider. This caused real
// caption text to run off both edges of a live published pin. Photon has no
// actual text-measurement function, so exact width still can't be known —
// but font size is now chosen ADAPTIVELY per caption (shrinks for longer
// lines, using a more conservative width estimate), instead of a single
// fixed size that only happened to work for short captions.
function drawCaptionOnImage(imageBase64, captionText) {
  const inputBytes = base64ToUint8Array(imageBase64);
  const image = PhotonImage.new_from_byteslice(inputBytes);

  const imgWidth = image.get_width();
  const imgHeight = image.get_height();

  const lines = captionText.split('\n').filter((l) => l.trim().length > 0);
  const margin = imgWidth * 0.08;
  const maxTextWidth = imgWidth - margin * 2;
  const charWidthRatio = 0.64; // conservative for bold ALL-CAPS — err toward shrinking, not overflowing
  const maxFontSize = Math.round(imgWidth * 0.072);
  const minFontSize = Math.round(imgWidth * 0.035); // legibility floor

  // Fit to the LONGEST line, then use that one size for every line so the
  // caption looks visually consistent rather than mismatched sizes.
  let fontSize = maxFontSize;
  lines.forEach((line) => {
    const neededFontSize = Math.floor(maxTextWidth / (line.length * charWidthRatio));
    fontSize = Math.min(fontSize, neededFontSize);
  });
  fontSize = Math.max(fontSize, minFontSize);

  // FIXED: 1.3x produced visibly overlapping lines on a real published pin
  // (photon-rs's rendered glyph height is clearly taller than fontSize alone
  // suggests, and there's no text-measurement function to check against —
  // same "calibrate from what we actually observed" situation as the width
  // fix). Bumped well past what seemed reasonable to leave real margin for
  // error rather than risk overlap again.
  const lineHeight = fontSize * 2.0;
  const totalHeight = lines.length * lineHeight;
  const startY = imgHeight - totalHeight - Math.round(imgHeight * 0.07); // bottom-anchored, matches reference pins

  lines.forEach((line, i) => {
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

function base64ToUint8Array(base64) {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
