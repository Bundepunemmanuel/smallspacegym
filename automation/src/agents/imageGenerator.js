// Image Prompter + Generator — Agent 5 of 7
// Upgrades:
//  - Primary model: @cf/black-forest-labs/flux-2-klein-9b at 768x1152 (0.88 MP, <1 MP tier)
//  - Fallback model on retry: @cf/black-forest-labs/flux-2-dev (steps=20, guidance=3.5)
//    when daily Neuron budget allows
//  - Optional reference image guidance from page_content.reference_image_url
//  - Uses literal visual_spec + full stripped body_html (not a 300-char blog slice)
//  - Eliminates forced starter-pack props (water bottle, towel, book) and
//    self-sabotaging prompt phrases ("phone photo", "not a render", "no text")
//  - Sanitizes final prompt in code before calling Workers AI
//  - Tracks daily Neurons against the 10,000 free/day cap and saves via storage.js

import {
  STATUS,
  STOCK_ONLY_CATEGORIES,
  DAILY_AI_BOARD_CAP,
  DAILY_STOCK_BOARD_CAP,
  MODEL_IMAGE_PRIMARY,
  MODEL_IMAGE_FALLBACK,
  IMAGE_GEN_WIDTH,
  IMAGE_GEN_HEIGHT,
  PIN_WIDTH,
  PIN_HEIGHT,
} from '../config.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { logRun } from '../lib/log.js';
import { saveImage } from '../lib/storage.js';
import { searchStockPhotos, downloadAndFormatStockPin } from '../lib/stockPhotos.js';
import {
  estimateImageNeurons,
  canAffordNeurons,
  recordNeurons,
  enqueueForReview,
  recordTopicError,
} from '../lib/usage.js';
import { PhotonImage, resize, crop, SamplingFilter } from '@cf-wasm/photon/workerd';

const JPEG_QUALITY = 82;
const MAX_REF_IMAGE_BYTES = 4 * 1024 * 1024;
const DEV_STEPS = 20;

const FORBIDDEN_PROMPT_PHRASES = [
  /\bhyperrealistic\b/gi,
  /\bphotorealistic\b/gi,
  /\b8k\b/gi,
  /\b4k\b/gi,
  /\bprofessional\b/gi,
  /\bstudio lighting\b/gi,
  /\bcinematic\b/gi,
  /\brender\b/gi,
  /\bphone photo\b/gi,
  /\biphone\b/gi,
  /\bandroid\b/gi,
  /\bsmartphone\b/gi,
  /\bscreenshot\b/gi,
  /\bwater bottle\b/gi,
  /\bfolded towel\b/gi,
  /\bhand towel\b/gi,
  /\bstack of books\b/gi,
  /\bbooks on a shelf\b/gi,
  /\bmagazine\b/gi,
  /\bbook\b/gi,
  /\bwatermark\b/gi,
  /\blogo\b/gi,
  /\bbrand name\b/gi,
  /\blegible text\b/gi,
  /\bno text\b/gi,
  /\btext\b/gi,
  /\baddress\b/gi,
  /\bmail\b/gi,
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getTodayBoardCounts(env) {
  const stockList = Array.from(STOCK_ONLY_CATEGORIES);
  const placeholders = stockList.map(() => '?').join(',');

  // Count both published today AND already in-flight past image gen so multi-wave
  // runs don't over-produce past the 6 AI / 2 stock daily targets.
  const pubRow = await env.DB
    .prepare(
      `SELECT
         SUM(CASE WHEN t.category_slug IN (${placeholders}) THEN 1 ELSE 0 END) AS stock_pub,
         SUM(CASE WHEN t.category_slug NOT IN (${placeholders}) THEN 1 ELSE 0 END) AS ai_pub
       FROM published_pages pp
       JOIN topics t ON t.id = pp.topic_id
       WHERE date(pp.published_at) = date('now')`
    )
    .bind(...stockList, ...stockList)
    .first();

  const inflightRow = await env.DB
    .prepare(
      `SELECT
         SUM(CASE WHEN category_slug IN (${placeholders}) THEN 1 ELSE 0 END) AS stock_inflight,
         SUM(CASE WHEN category_slug NOT IN (${placeholders}) THEN 1 ELSE 0 END) AS ai_inflight
       FROM topics
       WHERE status IN (?, ?, ?)`
    )
    .bind(...stockList, ...stockList, STATUS.QA_PENDING, STATUS.APPROVED, STATUS.QUEUED_FOR_REVIEW)
    .first();

  return {
    stockUsed: Number(pubRow?.stock_pub || 0) + Number(inflightRow?.stock_inflight || 0),
    aiUsed: Number(pubRow?.ai_pub || 0) + Number(inflightRow?.ai_inflight || 0),
  };
}

export async function runImageGenerator(
  env,
  { maxAiPerRun = 2, maxStockPerRun = 1, useDevFallback = false } = {}
) {
  const { stockUsed, aiUsed } = await getTodayBoardCounts(env);
  const aiQuota = Math.max(0, Math.min(maxAiPerRun, DAILY_AI_BOARD_CAP - aiUsed));
  const stockQuota = Math.max(0, Math.min(maxStockPerRun, DAILY_STOCK_BOARD_CAP - stockUsed));

  const stockList = Array.from(STOCK_ONLY_CATEGORIES);
  const placeholders = stockList.map(() => '?').join(',');

  const pending = [];

  if (aiQuota > 0) {
    const { results: aiPending } = await env.DB
      .prepare(
        `SELECT t.id, t.category_slug, t.title, pc.body_html, pc.visual_spec,
                pc.reference_image_url, pc.qa_attempts, pc.image_attempts
         FROM topics t
         JOIN page_content pc ON pc.topic_id = t.id
         JOIN categories c ON c.slug = t.category_slug
         WHERE t.status = ? AND c.validated = 1 AND t.category_slug NOT IN (${placeholders})
         ORDER BY CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
                  CASE WHEN t.source = 'scout' THEN t.id END DESC,
                  t.id ASC
         LIMIT ?`
      )
      .bind(STATUS.WRITTEN, ...stockList, aiQuota)
      .all();
    pending.push(...(aiPending || []));
  }

  if (stockQuota > 0) {
    const { results: stockPending } = await env.DB
      .prepare(
        `SELECT t.id, t.category_slug, t.title, pc.body_html, pc.visual_spec,
                pc.reference_image_url, pc.qa_attempts, pc.image_attempts
         FROM topics t
         JOIN page_content pc ON pc.topic_id = t.id
         JOIN categories c ON c.slug = t.category_slug
         WHERE t.status = ? AND c.validated = 1 AND t.category_slug IN (${placeholders})
         ORDER BY CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
                  CASE WHEN t.source = 'scout' THEN t.id END DESC,
                  t.id ASC
         LIMIT ?`
      )
      .bind(STATUS.WRITTEN, ...stockList, stockQuota)
      .all();
    pending.push(...(stockPending || []));
  }

  if (!pending.length) {
    return [{
      info: `Nothing to generate this wave. Daily progress: AI ${aiUsed}/${DAILY_AI_BOARD_CAP}, Stock ${stockUsed}/${DAILY_STOCK_BOARD_CAP}.`,
    }];
  }

  const summary = [];
  let aiBudgetExhausted = false;

  for (const topic of pending) {
    const isStock = STOCK_ONLY_CATEGORIES.has(topic.category_slug);
    if (!isStock && aiBudgetExhausted) {
      summary.push({
        id: topic.id,
        title: topic.title,
        skipped: 'daily_neuron_budget_exhausted',
      });
      continue;
    }

    try {
      const result = isStock
        ? await selectStockPhotoForTopic(env, topic)
        : await generateOne(env, topic, { useDevFallback });

      if (result.skippedBudget) {
        aiBudgetExhausted = true;
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'daily_neuron_budget_exhausted',
          needed_neurons: result.neededNeurons,
        });
        await logRun(env, 'image_generator', topic.id, 'ok', 'skipped: daily Neuron budget reached');
        continue; // keep processing stock-only topics (0 Neurons)
      }

      if (result.noStockMatch) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'no_stock_photo_found_flagged_for_review',
          providers: result.providers,
          errors: result.errors,
        });
        await logRun(env, 'image_generator', topic.id, 'ok', 'stock-only: no unused matching photo — queued for manual check');
        continue;
      }

      summary.push({
        id: topic.id,
        title: topic.title,
        model: result.model,
        used_reference_image: result.usedRefImage,
        neurons_estimated: result.neurons,
        image_prompt: result.imagePrompt,
        dimensions: `${PIN_WIDTH}x${PIN_HEIGHT}`,
        size_kb: result.sizeKb,
        storage: result.storage,
        image: [{ title: 'View clean hero image', url: `/image/${topic.id}`, snippet: result.imagePrompt.slice(0, 150) }],
      });
      await logRun(env, 'image_generator', topic.id, 'ok', `${result.model}, ref=${result.usedRefImage}, ${result.sizeKb}KB (~${result.neurons} neurons)`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'image_generator', err.message);
      summary.push({ id: topic.id, title: topic.title, error: err.message, stuck });
      await logRun(env, 'image_generator', topic.id, 'error', err.message);
    }
    await sleep(1500);
  }

  return summary;
}

function sanitizePrompt(raw) {
  let clean = String(raw || '').trim();
  for (const re of FORBIDDEN_PROMPT_PHRASES) {
    clean = clean.replace(re, '');
  }
  return clean
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*,/g, ',')
    .replace(/^[,.\s]+|[,.\s]+$/g, '')
    .trim();
}

async function fetchReferenceImageBlob(url) {
  if (!url || !url.startsWith('https://')) return null;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'smallspacegym-automation-worker' },
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.startsWith('image/jpeg') && !contentType.startsWith('image/png') && !contentType.startsWith('image/webp')) {
      return null;
    }
    const buf = await res.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_REF_IMAGE_BYTES) return null;
    return new Blob([buf], { type: contentType.split(';')[0] });
  } catch {
    return null;
  }
}

async function pickModelAndBudget(env, topic, hasRefImage, { useDevFallback = false } = {}) {
  const isRetry = Number(topic.qa_attempts || 0) >= 1;
  const fallbackCost = estimateImageNeurons(MODEL_IMAGE_FALLBACK, IMAGE_GEN_WIDTH, IMAGE_GEN_HEIGHT, {
    steps: DEV_STEPS,
    hasRefImage,
  });
  const primaryCost = estimateImageNeurons(MODEL_IMAGE_PRIMARY, IMAGE_GEN_WIDTH, IMAGE_GEN_HEIGHT, {
    hasRefImage,
  });

  // Automated runs stay on flux-2-klein-9b so one retry never wipes out 3+ images
  // of daily free Neurons. flux-2-dev only runs when explicitly requested.
  if (useDevFallback && isRetry && (await canAffordNeurons(env, fallbackCost))) {
    return { model: MODEL_IMAGE_FALLBACK, neurons: fallbackCost, afford: true };
  }
  if (await canAffordNeurons(env, primaryCost)) {
    return { model: MODEL_IMAGE_PRIMARY, neurons: primaryCost, afford: true };
  }
  return { model: MODEL_IMAGE_PRIMARY, neurons: primaryCost, afford: false };
}

async function getUsedStockUrls(env) {
  const { results } = await env.DB
    .prepare(`SELECT stock_photo_url FROM page_content WHERE stock_photo_url IS NOT NULL AND stock_photo_url != ''`)
    .all();
  return new Set((results || []).map((r) => r.stock_photo_url));
}

const STOCK_FITNESS_QUERY_RE = /\b(pilates|yoga|mat|workout|exercise|fitness|dumbbell|dumbbells|kettlebell|resistance|band|foam roller|ankle weights|stretching|walking pad)\b/i;

// Stock-only photo path for boards in STOCK_ONLY_CATEGORIES.
// Strictly NEVER calls env.AI.run() / FLUX.2.
async function selectStockPhotoForTopic(env, topic) {
  const usedUrls = await getUsedStockUrls(env);

  let searchQuery = 'pilates yoga mat home workout';
  try {
    const queryResult = await askGeminiForJSON(
      env.GEMINI_API_KEY,
      `Write 1 short stock-photo search query (2 to 4 words) to find a vertical photo in Pexels / Unsplash / Pixabay for a small-space home Pilates or workout article.

CRITICAL RULES:
- The query MUST center on visible fitness or Pilates objects (e.g. "pilates mat dumbbells", "yoga mat resistance band", "home workout stretching mat", "foam roller yoga mat", "ankle weights workout").
- NEVER write generic household storage words alone like "basket", "behind door", "bedroom corner", "shelf", or "storage" — stock photo libraries return furniture, clothes, or outdoor street scenes for those.

Title: "${topic.title}"
Visual spec: ${topic.visual_spec || '(none)'}

Respond ONLY with JSON: {"query": "..."}`
    );
    if (typeof queryResult.query === 'string' && queryResult.query.trim().length >= 5) {
      const candidate = queryResult.query.trim().slice(0, 60);
      searchQuery = STOCK_FITNESS_QUERY_RE.test(candidate)
        ? candidate
        : `${candidate} pilates workout`.slice(0, 70);
    }
  } catch {
    // Keep deterministic fitness query
  }

  const { candidates, providers, errors } = await searchStockPhotos(env, searchQuery, {
    perPage: 15,
    excludedUrls: usedUrls,
    requireFitnessContext: true,
  });

  // Fallback broader fitness queries if the first returned nothing usable
  let pool = candidates;
  const fallbackQueries = ['pilates yoga mat dumbbells home', 'home workout yoga mat'];
  for (const fq of fallbackQueries) {
    if (pool.length) break;
    const broader = await searchStockPhotos(env, fq, {
      perPage: 15,
      excludedUrls: usedUrls,
      requireFitnessContext: true,
    });
    pool = broader.candidates;
    errors.push(...broader.errors);
  }

  if (!pool.length) {
    await env.DB
      .prepare(`UPDATE topics SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(
        STATUS.NEEDS_MANUAL_CHECK,
        `Stock-only board: no unused photo matched "${searchQuery}" (${errors.join('; ') || '0 results'})`,
        topic.id
      )
      .run();
    await enqueueForReview(env, topic.id);
    return { noStockMatch: true, providers, errors };
  }

  // Pick candidate based on retry count so QA retries always try a fresh photo
  const attemptIdx = Number(topic.image_attempts || 0);
  const ordered = attemptIdx < pool.length
    ? pool.slice(attemptIdx).concat(pool.slice(0, attemptIdx))
    : pool;

  let chosen = null;
  let outputBytes = null;
  const downloadErrors = [];

  for (const candidate of ordered.slice(0, 4)) {
    try {
      outputBytes = await downloadAndFormatStockPin(candidate);
      chosen = candidate;
      break;
    } catch (err) {
      downloadErrors.push(`${candidate.provider}#${candidate.id}: ${err.message}`);
    }
  }

  if (!chosen || !outputBytes) {
    throw new Error(`All stock photo downloads failed: ${downloadErrors.join('; ')}`);
  }

  const outputBase64 = uint8ArrayToBase64(outputBytes);
  const sizeKb = Math.round(outputBytes.length / 1024);
  const saved = await saveImage(env, topic.id, 'hero', outputBase64);
  const modelTag = `stock:${chosen.provider}`;
  const stockUrl = chosen.pageUrl || chosen.downloadUrl;

  await env.DB
    .prepare(
      `UPDATE page_content
       SET image_prompt = ?,
           image_model = ?,
           stock_photo_url = ?,
           stock_credit = ?,
           image_attempts = COALESCE(image_attempts, 0) + 1,
           updated_at = datetime('now')
       WHERE topic_id = ?`
    )
    .bind(`stock query: ${searchQuery}`, modelTag, stockUrl, chosen.credit, topic.id)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.QA_PENDING, topic.id)
    .run();

  return {
    imagePrompt: `stock query: ${searchQuery} (${chosen.credit})`,
    sizeKb,
    model: modelTag,
    usedRefImage: false,
    neurons: 0,
    storage: saved.storage,
  };
}

async function generateOne(env, topic, { useDevFallback = false } = {}) {
  const fullBody = (topic.body_html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const visualSpec = (topic.visual_spec || '').trim();
  const refBlob = await fetchReferenceImageBlob(topic.reference_image_url);
  const usedRefImage = Boolean(refBlob);

  const budget = await pickModelAndBudget(env, topic, usedRefImage, { useDevFallback });
  if (!budget.afford) {
    return { skippedBudget: true, neededNeurons: budget.neurons };
  }

  const refInstruction = usedRefImage
    ? 'A real product reference photo is attached. Describe placing that exact object accurately into an ordinary, tidy rented apartment space without altering its shape or mechanism.'
    : 'Describe the exact physical geometry, materials, finish, and contact points clearly so the object is unmistakable.';

  const retryHint = Number(topic.qa_attempts || 0) >= 1
    ? '\nIMPORTANT: The previous image failed QA. Simplify the camera framing, get closer to the subject so its mounting/folding mechanism is unmistakably clear, and remove all background distractions.'
    : '';

  const promptResult = await askGeminiForJSON(
    env.GEMINI_API_KEY,
    `You write concise, concrete image-generation prompts for FLUX.2 describing a single vertical 2:3 photograph of a small-space, renter-friendly home gym setup inside a clean, ordinary apartment.

RULES:
- Describe ONLY the gym object/setup, its exact physical mechanism and mounting/resting contact point, and the bare apartment surfaces around it (matte drywall, wood or carpet floor, doorway trim, closet rod, bed frame, or balcony railing).
- Photography style: natural window daylight, candid slightly off-center eye-level framing, clean everyday apartment, plain unbranded matte surfaces, modest depth of field.
- ${refInstruction}
- Do NOT add unrelated clutter or starter-pack props (NO bottles, NO towels, NO books, NO magazines, NO plants, NO mail).
- Do NOT mention forbidden concepts at all (do not write phrases like "no logos", "no text", "not a render", "phone photo", "screenshot", "8k", "cinematic", "hyperrealistic", "studio lighting"). Only describe what IS visibly in the frame.
- Keep the prompt under 75 words, plain English sentences.${retryHint}

Category: ${topic.category_slug}
Page title: "${topic.title}"
Literal visual specification: ${visualSpec || '(not provided — derive strictly from title and page content)'}
Full page context: ${fullBody}

Respond ONLY with JSON: {"image_prompt": "..."}`
  );

  const fallbackPrompt = sanitizePrompt(
    `Vertical candid daylight photograph inside a clean ordinary apartment showing ${visualSpec || topic.title}. Plain matte walls, simple unbranded surfaces, clear focus on the setup and how it sits in the space.`
  );
  const candidatePrompt = typeof promptResult.image_prompt === 'string'
    ? sanitizePrompt(promptResult.image_prompt)
    : '';
  const imagePrompt = candidatePrompt.length >= 25 ? candidatePrompt : fallbackPrompt;

  // Build FLUX.2 multipart payload
  const form = new FormData();
  form.append('prompt', imagePrompt);
  form.append('width', String(IMAGE_GEN_WIDTH));
  form.append('height', String(IMAGE_GEN_HEIGHT));

  if (budget.model === MODEL_IMAGE_FALLBACK) {
    form.append('steps', String(DEV_STEPS));
    form.append('guidance', '3.5');
    if (refBlob) {
      form.append('image_0', refBlob, 'reference.jpg');
    }
  } else if (refBlob) {
    form.append('input_image', refBlob, 'reference.jpg');
  }

  const formResponse = new Response(form);
  const aiResponse = await env.AI.run(budget.model, {
    multipart: {
      body: formResponse.body,
      contentType: formResponse.headers.get('content-type'),
    },
  });

  if (!aiResponse || !aiResponse.image) {
    throw new Error(`Workers AI (${budget.model}) returned no image data`);
  }

  await recordNeurons(env, budget.model, budget.neurons);

  // Center-crop to exact 2:3 if needed, then upscale cleanly from 768x1152 -> 1000x1500
  const inputBytes = base64ToUint8Array(aiResponse.image);
  const inputImage = PhotonImage.new_from_byteslice(inputBytes);

  const srcWidth = inputImage.get_width();
  const srcHeight = inputImage.get_height();

  let cropWidth = Math.round(srcHeight * (2 / 3));
  let cropHeight = srcHeight;
  if (cropWidth > srcWidth) {
    cropWidth = srcWidth;
    cropHeight = Math.round(srcWidth * (3 / 2));
  }
  const x1 = Math.max(0, Math.floor((srcWidth - cropWidth) / 2));
  const y1 = Math.max(0, Math.floor((srcHeight - cropHeight) / 2));
  const x2 = x1 + cropWidth;
  const y2 = y1 + cropHeight;

  const croppedImage = crop(inputImage, x1, y1, x2, y2);
  const resizedImage = resize(croppedImage, PIN_WIDTH, PIN_HEIGHT, SamplingFilter.Lanczos3);
  const outputBytes = resizedImage.get_bytes_jpeg(JPEG_QUALITY);

  inputImage.free();
  croppedImage.free();
  resizedImage.free();

  const outputBase64 = uint8ArrayToBase64(outputBytes);
  const sizeKb = Math.round(outputBytes.length / 1024);

  const saved = await saveImage(env, topic.id, 'hero', outputBase64);

  await env.DB
    .prepare(
      `UPDATE page_content
       SET image_prompt = ?,
           image_model = ?,
           image_attempts = COALESCE(image_attempts, 0) + 1,
           updated_at = datetime('now')
       WHERE topic_id = ?`
    )
    .bind(imagePrompt, budget.model, topic.id)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.QA_PENDING, topic.id)
    .run();

  return {
    imagePrompt,
    sizeKb,
    model: budget.model,
    usedRefImage,
    neurons: budget.neurons,
    storage: saved.storage,
  };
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
