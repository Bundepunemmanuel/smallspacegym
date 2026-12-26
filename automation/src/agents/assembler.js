// Assembler + Publisher — Agent 7 of 7 (Apartment Paws)
// Separates clean hero photo (images/{cat}-{slug}.jpg) from the Pinterest pin
// graphic (images/pins/{cat}-{slug}.jpg, with scrim + Montserrat ExtraBold hook).
// Renders HTML matching the Apartment Paws editorial design system (breadcrumb,
// favicon, anti-slop prose normalization, buying checklist) and keeps hub guide
// lists + sitemap.xml automatically updated on GitHub.

import {
  STATUS,
  SITE_NAME,
  BRAND_BOARDS,
  DAILY_POSTING_CAP,
  PIN_WIDTH,
  PIN_HEIGHT,
  buildFilePath,
  buildUrl,
  deriveHeroImageFileName,
  derivePinImageFileName,
  getSiteBaseUrl,
} from '../config.js';
import { askGroqForJSON, requirePlainObject } from '../lib/groq.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { commitFileToGitHub, readFileFromGitHub, utf8ToBase64 } from '../lib/github.js';
import { loadImageBase64, saveImage, uint8ArrayToBase64 } from '../lib/storage.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';
import { logRun } from '../lib/log.js';
import { PhotonImage } from '@cf-wasm/photon/workerd';
import { Resvg } from '@cf-wasm/resvg/workerd';

const MAX_CAPTION_CHARS_PER_LINE = 22;
const MAX_CAPTION_LINES = 2;
const CAPTION_FONT_URL = 'https://cdn.jsdelivr.net/fontsource/fonts/montserrat@latest/latin-800-normal.ttf';
const HUB_MARKERS = {
  start: '<!-- WORKER_GUIDES_START -->',
  end: '<!-- WORKER_GUIDES_END -->',
};

const STARTER_GUIDE_BY_CATEGORY = {
  'pet-hair-sofa-protection': {
    href: 'pet-hair-sofa-protection/washable-quilted-sofa-cover-fur.html',
    title: 'Quilted Sofa Covers That Actually Stay Put',
    description: 'How washable quilted sofa covers with silicone grip backing and foam tuck anchors protect rental upholstery from embedded dog and cat hair.',
  },
  'senior-dog-joint-comfort': {
    href: 'senior-dog-joint-comfort/orthopedic-bed-non-slip-runner-senior-dog.html',
    title: 'Pairing an Orthopedic Bed With Non-Slip Runners',
    description: 'Why combining a solid foam orthopedic dog bed with gripped hallway runners protects aging dogs from slipping on slick apartment hardwood floors.',
  },
  'apartment-dog-enrichment': {
    href: 'apartment-dog-enrichment/snuffle-mat-quiet-apartment-enrichment.html',
    title: 'Using a Snuffle Mat for Quiet Apartment Afternoons',
    description: 'How scent foraging on a washable fabric snuffle mat keeps indoor apartment dogs calm and quiet without loud toys or heavy clutter.',
  },
  'cat-window-corners': {
    href: 'cat-window-corners/window-hammock-vertical-sisal-post.html',
    title: 'One Sunny Window Perch Over a Tall Sisal Post',
    description: 'How pairing a renter-safe suction window hammock with a full-height sisal scratching post gives indoor cats vertical space and protects rental trim.',
  },
  'mess-free-feeding-odor': {
    href: 'mess-free-feeding-odor/silicone-spill-tray-pet-air-purifier.html',
    title: 'Lipped Silicone Trays and Small-Room Odor Control',
    description: 'Protect rental hardwood floors from water bowl drips using a raised silicone spill tray paired with a compact carbon-stage air purifier.',
  },
};

let cachedFontBuffer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runAssembler(env, { batchSize = 10 } = {}) {
  const alreadyPublishedToday = await countPublishedToday(env);
  const remainingToday = DAILY_POSTING_CAP - alreadyPublishedToday;

  if (remainingToday <= 0) {
    return [{ info: `Daily posting cap (${DAILY_POSTING_CAP}) already reached — ${alreadyPublishedToday} published today.` }];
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
  let publishedAny = false;

  for (const topic of pending || []) {
    try {
      const result = await assembleOne(env, topic);
      if (result.outcome === 'published') publishedAny = true;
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

  if (publishedAny) {
    try {
      await updateSitemapOnGitHub(env, getSiteBaseUrl(env));
    } catch (err) {
      await logRun(env, 'assembler', null, 'warn', `sitemap update skipped: ${err.message}`);
    }
  }

  summary.push({ info: `Processed ${(pending || []).length} approved item(s). Daily cap: ${DAILY_POSTING_CAP}, published earlier today: ${alreadyPublishedToday}.` });
  return summary;
}

async function countPublishedToday(env) {
  const row = await env.DB
    .prepare(`SELECT COUNT(*) as n FROM published_pages WHERE date(published_at) = date('now')`)
    .first();
  return row.n;
}

async function assembleOne(env, topic) {
  const baseUrl = getSiteBaseUrl(env);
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

  let written = await writeCaptionPackage(env, topic, bodyText);
  let captionLines = wrapCaptionLines(written.caption, MAX_CAPTION_CHARS_PER_LINE, MAX_CAPTION_LINES);

  if (captionLines.overflowed) {
    written = await writeCaptionPackage(
      env,
      topic,
      bodyText,
      'Previous caption was too long. Strictly keep EACH line under 20 characters and max 2 lines.'
    );
    captionLines = wrapCaptionLines(written.caption, MAX_CAPTION_CHARS_PER_LINE, MAX_CAPTION_LINES);
  }
  const safeCaption = captionLines.lines.join('\n');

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

  const overlayEnabled = String(env.PIN_CAPTION_OVERLAY || 'true').toLowerCase() !== 'false';
  const pinImageBase64 = overlayEnabled
    ? await renderPinImageWithCaption(heroImageBase64, captionLines.lines)
    : heroImageBase64;

  await saveImage(env, topic.id, 'pin', pinImageBase64);

  const filePath = buildFilePath(topic.category_slug, topic.title);
  const pageUrl = buildUrl(baseUrl, topic.category_slug, topic.title);
  const heroImageFileName = deriveHeroImageFileName(filePath);
  const pinImageFileName = derivePinImageFileName(filePath);
  const flagshipPath = (category.flagship_url || '').replace(/^\//, '');

  const pageHtml = buildPageHtml({
    baseUrl,
    title: normalizeEditorialProse(topic.title),
    metaDescription: truncateMeta(topic.meta_description || ''),
    bodyHtml: normalizeEditorialProse(topic.body_html || ''),
    altText: normalizeEditorialProse(written.alt_text || topic.title),
    imageFileName: heroImageFileName,
    pageUrl,
    flagshipPath,
    categorySlug: topic.category_slug,
    categoryName: category.name,
    stockCredit: topic.stock_credit || null,
  });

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
    `Add Apartment Paws guide: ${topic.title}`
  );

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

  if (flagshipPath) {
    try {
      await updateCategoryHubOnGitHub(env, topic.category_slug, flagshipPath, topic.title);
    } catch (err) {
      await logRun(env, 'assembler', topic.id, 'warn', `hub list update skipped for ${flagshipPath}: ${err.message}`);
    }
  }

  return { outcome: 'published', url: pageUrl, caption: written.caption };
}

async function updateCategoryHubOnGitHub(env, categorySlug, flagshipPath, latestTitle) {
  const hubFile = await readFileFromGitHub(env, flagshipPath);
  if (!hubFile || !hubFile.text.includes(HUB_MARKERS.start) || !hubFile.text.includes(HUB_MARKERS.end)) {
    return;
  }

  const { results: publishedRows } = await env.DB
    .prepare(
      `SELECT pp.file_path, t.title, pc.meta_description
       FROM published_pages pp
       JOIN topics t ON t.id = pp.topic_id
       JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.category_slug = ? AND pp.file_path IS NOT NULL
       ORDER BY pp.published_at DESC, pp.id DESC
       LIMIT 40`
    )
    .bind(categorySlug)
    .all();

  const seenHrefs = new Set();
  const entries = [];

  for (const row of publishedRows || []) {
    const href = String(row.file_path || '').replace(/^\/+/, '');
    if (!href || seenHrefs.has(href)) continue;
    seenHrefs.add(href);
    entries.push({
      href,
      title: normalizeEditorialProse(row.title || href),
      description: truncateMeta(row.meta_description || ''),
    });
  }

  const starter = STARTER_GUIDE_BY_CATEGORY[categorySlug];
  if (starter && !seenHrefs.has(starter.href)) {
    seenHrefs.add(starter.href);
    entries.push(starter);
  }

  const listItemsHtml = entries
    .map(
      (entry) =>
        `      <li>\n        <a class="guide-list-title" href="${escapeHtml(entry.href)}">${escapeHtml(entry.title)}</a>\n        <p class="guide-list-desc">${escapeHtml(entry.description)}</p>\n      </li>`
    )
    .join('\n');

  const startIdx = hubFile.text.indexOf(HUB_MARKERS.start) + HUB_MARKERS.start.length;
  const endIdx = hubFile.text.indexOf(HUB_MARKERS.end);
  if (endIdx < startIdx) return;

  const updatedHtml =
    hubFile.text.slice(0, startIdx) +
    '\n' +
    listItemsHtml +
    '\n      ' +
    hubFile.text.slice(endIdx);

  if (updatedHtml === hubFile.text) return;

  await commitFileToGitHub(
    env,
    flagshipPath,
    utf8ToBase64(updatedHtml),
    `Update ${categorySlug} guide index: ${latestTitle}`,
    hubFile.sha
  );
}

async function updateSitemapOnGitHub(env, baseUrl) {
  const { results: publishedRows } = await env.DB
    .prepare(`SELECT url FROM published_pages WHERE url IS NOT NULL ORDER BY published_at DESC, id DESC LIMIT 400`)
    .all();

  const staticUrls = [
    `${baseUrl}/`,
    `${baseUrl}/info.html`,
    ...BRAND_BOARDS.map((b) => `${baseUrl}/${b.file}`),
    ...Object.values(STARTER_GUIDE_BY_CATEGORY).map((s) => `${baseUrl}/${s.href}`),
  ];

  const allUrls = [];
  const seen = new Set();
  for (const url of [...staticUrls, ...(publishedRows || []).map((r) => r.url)]) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    allUrls.push(url);
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${allUrls
    .map((u) => `  <url><loc>${escapeXml(u)}</loc></url>`)
    .join('\n')}\n</urlset>\n`;

  const existing = await readFileFromGitHub(env, 'sitemap.xml');
  if (existing && existing.text === xml) return;

  await commitFileToGitHub(
    env,
    'sitemap.xml',
    utf8ToBase64(xml),
    'Update sitemap.xml with newly published guides',
    existing ? existing.sha : null
  );
}

async function writeCaptionPackage(env, topic, bodyText, extraConstraint = '') {
  const systemPrompt = `You write high-CTR Pinterest pin captions for Apartment Paws, a practical guide site solving everyday dog and cat problems in small apartments. The caption is rendered as bold ALL-CAPS white text at the bottom of the pin photo.

HARD LENGTH LIMIT:
- Maximum 2 lines (use \\n between lines)
- Maximum 20 characters per line (spaces included)
- Total under 40 characters

STYLE — tight, problem-first 2-line ALL-CAPS hooks built to earn clicks from frustrated pet owners:
Examples:
- "FUR ON THE SOFA?\nWASHABLE FIX."
- "OLD DOG SLIPS?\nADD TRACTION."
- "BORED AT HOME?\nSNIFF FIRST."
- "CLAWS ON TRIM?\nGO VERTICAL."
- "WATER ON WOOD?\nCONTAIN IT."

HONESTY: every claim must match the page content — no fake cures, no clickbait lies.

Also write a one-sentence pin description tailored for Pinterest search, and literal accessibility alt_text describing the photo.${extraConstraint ? `\n\n${extraConstraint}` : ''}

Respond ONLY with JSON: {"caption": "LINE ONE\\nLINE TWO", "pin_description": "...", "alt_text": "..."}`;

  const userPrompt = `Page title: "${topic.title}"
Board: ${topic.category_slug}
Page content: ${bodyText}`;

  const result = requirePlainObject(
    await askGroqForJSON(env.GROQ_API_KEY, { systemPrompt, userPrompt, temperature: 0.65, maxTokens: 700 }),
    'Caption package'
  );

  return {
    caption: typeof result.caption === 'string' && result.caption.trim() ? result.caption.trim().toUpperCase() : topic.title.toUpperCase(),
    pin_description: typeof result.pin_description === 'string' ? result.pin_description.trim() : topic.meta_description || '',
    alt_text: typeof result.alt_text === 'string' ? result.alt_text.trim() : topic.title,
  };
}

async function verifyCaptionPromise(env, caption, title, bodyText) {
  if (!env.GEMINI_API_KEY) {
    return {
      match: false,
      missingKey: true,
      reason: 'GEMINI_API_KEY not set — failing closed to protect publishing quality',
    };
  }

  const prompt = `Verify a Pinterest pin caption against the article it links to on Apartment Paws.

Caption: "${caption.replace(/\n/g, ' / ')}"
Page title: "${title}"
Page content: "${bodyText}"

Does the page honestly support what the caption promises? Reject any misleading claims, medical cure promises, or bait-and-switch.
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
  const scrimTop = Math.round(PIN_HEIGHT * 0.64);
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
      <stop offset="48%" stop-color="#000000" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.86"/>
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

function normalizeEditorialProse(text) {
  return String(text || '')
    .replace(/[\u2010\u2011\u2012\u2212]/g, '-')
    .replace(/\u202F|\u00A0/g, ' ')
    .replace(/\s*[\u2014\u2013]\s*/g, ', ');
}

function truncateMeta(text, maxLen = 158) {
  const clean = normalizeEditorialProse(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastBreak = Math.max(sliced.lastIndexOf('. '), sliced.lastIndexOf(' '));
  const trimmed = (lastBreak > 60 ? sliced.slice(0, lastBreak) : sliced).replace(/[,;:\s-]+$/, '');
  return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

function buildPageHtml({ baseUrl, title, metaDescription, bodyHtml, altText, imageFileName, pageUrl, flagshipPath, categorySlug, categoryName, stockCredit }) {
  const creditHtml = stockCredit
    ? `\n    <figcaption class="fig-caption" style="text-align:center">Photo: ${escapeHtml(stockCredit)}</figcaption>`
    : '';
  const ogImage = `${baseUrl}/images/${imageFileName}`;
  const navLinks = BRAND_BOARDS
    .map((b) => `      <a href="../${b.file}"${b.slug === categorySlug ? ' aria-current="page"' : ''}>${escapeHtml(b.nav)}</a>`)
    .join('\n');
  const extraLinks = BRAND_BOARDS
    .filter((b) => b.slug !== categorySlug)
    .slice(0, 3)
    .map((b) => `      <li><a href="../${b.file}">${escapeHtml(b.label)}</a></li>`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} | ${escapeHtml(SITE_NAME)}</title>
<meta name="description" content="${escapeHtml(metaDescription || '')}">
<link rel="canonical" href="${escapeHtml(pageUrl)}">
<meta property="og:type" content="article">
<meta property="og:title" content="${escapeHtml(title)} | ${escapeHtml(SITE_NAME)}">
<meta property="og:description" content="${escapeHtml(metaDescription || '')}">
<meta property="og:image" content="${escapeHtml(ogImage)}">
<link rel="icon" href="../favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="../styles.css">
</head>
<body>

<header class="site">
  <div class="header-inner">
    <a href="../index.html" class="brand">${escapeHtml(SITE_NAME)}</a>
    <nav class="site" aria-label="Primary">
${navLinks}
    </nav>
    <a href="../info.html#about" class="header-cta">About</a>
  </div>
</header>

<main class="wrap">
  <div class="article-head">
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href="../index.html">Home</a>
      <span aria-hidden="true">/</span>
      <a href="../${flagshipPath}">${escapeHtml(categoryName)}</a>
    </nav>
    <h1>${escapeHtml(title)}</h1>
  </div>

  <figure class="article-figure">
    <img src="../images/${imageFileName}" alt="${escapeHtml(altText || title)}" class="hero-img" referrerpolicy="no-referrer">${creditHtml}
  </figure>

  <article class="article-body">
    ${bodyHtml}
  </article>

  <div class="related-links">
    <h2>More apartment pet fixes</h2>
    <ul>
      <li><a href="../${flagshipPath}">&larr; Back to ${escapeHtml(categoryName)}</a></li>
${extraLinks}
    </ul>
  </div>
</main>

<footer class="site">
  <div class="footer-inner">
    <span>© 2026 ${escapeHtml(SITE_NAME)}</span>
    <nav aria-label="Footer">
      <a href="../index.html">Home</a> ·
      <a href="../info.html#about">About</a> ·
      <a href="../info.html#disclosure">Disclosure</a> ·
      <a href="../info.html#privacy">Privacy</a> ·
      <a href="../info.html#contact">Contact</a>
    </nav>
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
