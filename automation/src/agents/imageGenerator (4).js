// Image Prompter + Generator — Agent 5 of 7 (combined, per the handoff doc)
//
// For each 'written' topic:
//  1. Groq writes the image prompt, following the established formula:
//     real-phone-photo framing, 2-3 deliberate imperfections, explicit
//     avoidance of "hyperrealistic/8k/professional"-type words. Also bakes
//     in the known Image QA failure modes directly into the prompt (no
//     legible text/logos, no visible personal info, not overly polished) —
//     cheaper to prevent at generation time than catch after, same lesson
//     Topic Scout taught us.
//  2. Workers AI (FLUX.2 klein-4b — switched from flux-1-schnell because
//     schnell kept rendering the wrong mechanical configuration: unfolded
//     treadmills for "folding" topics, no doorframe anchor visible at all,
//     horizontal bars for a vertical floor-to-ceiling pole. klein-4b is part
//     of the newer, more physically-grounded FLUX.2 family, and — unlike
//     schnell — accepts width/height directly, so we request close to our
//     real target size upfront.) It returns a base64 JPEG.
//  3. Photon (WASM image library, works natively in Workers) still crops
//     to an exact 2:3 ratio and re-encodes as JPEG at quality 80 as a safety
//     net, in case the model's actual output doesn't land on our exact
//     requested dimensions — resize → (re-encoding strips metadata as a
//     side effect) → compress, same order agreed on for image handling.

import { STATUS } from '../config.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { logRun } from '../lib/log.js';
import { PhotonImage, resize, crop, SamplingFilter } from '@cf-wasm/photon/workerd';

const TARGET_WIDTH = 1000;
const TARGET_HEIGHT = 1500; // 2:3 vertical, Pinterest's recommended pin size
const JPEG_QUALITY = 80;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runImageGenerator(env, { batchSize = 4 } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.title, pc.body_html
       FROM topics t JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.status = ? ORDER BY t.id ASC LIMIT ?`
    )
    .bind(STATUS.WRITTEN, batchSize)
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await generateOne(env, topic);
      summary.push({
        id: topic.id,
        title: topic.title,
        image_prompt: result.imagePrompt,
        dimensions: `${TARGET_WIDTH}x${TARGET_HEIGHT}`,
        size_kb: result.sizeKb,
        image: [{ title: 'View generated image', url: `/image/${topic.id}`, snippet: result.imagePrompt.slice(0, 150) }],
      });
      await logRun(env, 'image_generator', topic.id, 'ok', `generated image, ${result.sizeKb}KB`);
    } catch (err) {
      summary.push({ id: topic.id, title: topic.title, error: err.message });
      await logRun(env, 'image_generator', topic.id, 'error', err.message);
    }
    await sleep(1500);
  }

  return summary;
}

async function generateOne(env, topic) {
  const bodyPreview = (topic.body_html || '').replace(/<[^>]+>/g, ' ').slice(0, 300);

  // Step 1 — image prompt writing. MOVED FROM GROQ TO GEMINI: this agent
  // now shares a cron slot with Writer (to fit the Workers Free plan's
  // 5-cron-trigger limit), and the two need separate rate-limit budgets to
  // avoid the exact compounding-delay problem that broke the original
  // 6-schedule cron plan (all 6 agents sharing one Groq budget).
  const promptResult = await askGeminiForJSON(
    env.GEMINI_API_KEY,
    `You write image-generation prompts for FLUX.1, for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. The photo must look like an authentic phone snapshot of someone's real rented apartment — not a polished product shot or a render.

REQUIRED: explicitly describe it as a real, unedited phone photo (e.g. "shot like a real phone photo, not a render"). The goal is a NORMAL, clean apartment — not a showroom, but also not dirty, worn-down, or neglected. At most 1-2 small, natural touches that make it feel lived-in rather than staged: a few ordinary personal items nearby (a water bottle, a folded towel, a book on a shelf), natural/ordinary indoor lighting rather than dramatic studio lighting, a slightly candid composition rather than perfectly centered. Do NOT describe dust, stains, scuff marks, grime, dirt, or a worn/neglected look — a normal tidy apartment is not "too AI-looking," it's just normal, and overdoing wear/grime makes it look like a bad or neglected space instead.

FORBIDDEN WORDS — never include any of these in the prompt: hyperrealistic, 8k, professional, studio lighting, render, cinematic.

ALSO AVOID describing: any legible text, logo, or brand name visible in the scene; any visible street address, mail, or personal identifying information.

Compose the scene vertically/portrait-oriented where possible, since the output gets cropped to a tall 2:3 ratio afterward.

Category: ${topic.category_slug}
Page title: "${topic.title}"
Page excerpt: ${bodyPreview}

Respond ONLY with JSON: {"image_prompt": "..."}`
  );

  const imagePrompt = typeof promptResult.image_prompt === 'string' && promptResult.image_prompt.trim()
    ? promptResult.image_prompt.trim()
    : `A real phone photo of a small rented apartment featuring: ${topic.title}. Slightly cluttered, imperfect lighting, not a render.`;

  // Step 2 — FLUX generates the image (base64 JPEG, fixed resolution, no
  // aspect-ratio control — that's handled in step 3 instead).
  // flux-2-klein-4b (part of the newer, more physically-grounded FLUX.2
  // family, and effectively free at our volume — ~96 images/day within
  // Workers AI's 10,000 free neurons/day) requires multipart form-data even
  // for a plain prompt — a FormData passed through `new Response()` is the
  // trick that gets the correctly-encoded body + boundary header. Unlike
  // flux-1-schnell, this model DOES accept width/height directly, so we ask
  // for close to our real target size upfront instead of relying only on
  // cropping afterward.
  const form = new FormData();
  form.append('prompt', imagePrompt);
  form.append('width', String(TARGET_WIDTH));
  form.append('height', String(TARGET_HEIGHT));

  const formResponse = new Response(form);
  const formStream = formResponse.body;
  const formContentType = formResponse.headers.get('content-type');

  const aiResponse = await env.AI.run('@cf/black-forest-labs/flux-2-klein-4b', {
    multipart: { body: formStream, contentType: formContentType },
  });

  if (!aiResponse || !aiResponse.image) {
    throw new Error('Workers AI returned no image data');
  }

  // Step 3 — crop to 2:3, resize, compress. Photon rebuilds the file from
  // raw pixels, which strips any metadata as a natural side effect.
  const inputBytes = base64ToUint8Array(aiResponse.image);
  const inputImage = PhotonImage.new_from_byteslice(inputBytes);

  const srcWidth = inputImage.get_width();
  const srcHeight = inputImage.get_height();

  // Center-crop to a 2:3 (width:height) box within whatever FLUX returned.
  let cropWidth = Math.round(srcHeight * (2 / 3));
  let cropHeight = srcHeight;
  if (cropWidth > srcWidth) {
    // Source is narrower than 2:3 needs — crop height instead, full width.
    cropWidth = srcWidth;
    cropHeight = Math.round(srcWidth * (3 / 2));
  }
  const x1 = Math.max(0, Math.floor((srcWidth - cropWidth) / 2));
  const y1 = Math.max(0, Math.floor((srcHeight - cropHeight) / 2));
  const x2 = x1 + cropWidth;
  const y2 = y1 + cropHeight;

  const croppedImage = crop(inputImage, x1, y1, x2, y2);
  const resizedImage = resize(croppedImage, TARGET_WIDTH, TARGET_HEIGHT, SamplingFilter.Lanczos3);
  const outputBytes = resizedImage.get_bytes_jpeg(JPEG_QUALITY);

  inputImage.free();
  croppedImage.free();
  resizedImage.free();

  const outputBase64 = uint8ArrayToBase64(outputBytes);
  const sizeKb = Math.round(outputBytes.length / 1024);

  await env.DB
    .prepare(
      `UPDATE page_content SET image_prompt = ?, image_base64 = ?, updated_at = datetime('now') WHERE topic_id = ?`
    )
    .bind(imagePrompt, outputBase64, topic.id)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.QA_PENDING, topic.id)
    .run();

  return { imagePrompt, sizeKb };
}

function base64ToUint8Array(base64) {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000; // avoid call-stack overflow on large arrays
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}
