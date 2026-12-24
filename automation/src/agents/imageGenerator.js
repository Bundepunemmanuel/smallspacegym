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
import {
  estimateImageNeurons,
  canAffordNeurons,
  recordNeurons,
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

export async function runImageGenerator(env, { batchSize = 6, useDevFallback = false } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.title, pc.body_html, pc.visual_spec,
              pc.reference_image_url, pc.qa_attempts, pc.image_attempts
       FROM topics t JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.status = ? ORDER BY t.id ASC LIMIT ?`
    )
    .bind(STATUS.WRITTEN, batchSize)
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await generateOne(env, topic, { useDevFallback });
      if (result.skippedBudget) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'daily_neuron_budget_exhausted',
          needed_neurons: result.neededNeurons,
        });
        await logRun(env, 'image_generator', topic.id, 'ok', 'skipped: daily Neuron budget reached');
        break; // don't spam remaining items once budget is hit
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
