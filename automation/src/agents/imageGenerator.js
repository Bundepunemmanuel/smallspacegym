// Stock Photo Selector — Agent 5 of 7 (Apartment Paws — 100% Stock-Only)
// Strictly NEVER calls env.AI.run() / FLUX.2. Zero AI artifacts, zero Neurons.
// Picks verified vertical indoor dog/cat photos from Pixabay (plus Openverse /
// Wikimedia fallbacks, and Pexels/Unsplash automatically if keys are ever added).

import {
  STATUS,
  DAILY_POSTING_CAP,
  CATEGORY_SPECIES,
  CATEGORY_STOCK_FALLBACKS,
  PIN_WIDTH,
  PIN_HEIGHT,
} from '../config.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { logRun } from '../lib/log.js';
import { saveImage, uint8ArrayToBase64 } from '../lib/storage.js';
import { searchStockPhotos, downloadAndFormatStockPin } from '../lib/stockPhotos.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';

const SPECIES_WORD_RE = {
  dog: /\b(dog|dogs|puppy|golden retriever|corgi|terrier|labrador|bulldog|poodle)\b/i,
  cat: /\b(cat|cats|kitten|tabby|kitty|calico|siamese)\b/i,
  pet: /\b(dog|dogs|puppy|cat|cats|kitten|tabby|pet)\b/i,
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getTodayUsedCount(env) {
  const pubRow = await env.DB
    .prepare(`SELECT COUNT(*) AS n FROM published_pages WHERE date(published_at) = date('now')`)
    .first();
  const inflightRow = await env.DB
    .prepare(`SELECT COUNT(*) AS n FROM topics WHERE status IN (?, ?, ?)`)
    .bind(STATUS.QA_PENDING, STATUS.APPROVED, STATUS.QUEUED_FOR_REVIEW)
    .first();
  return Number(pubRow?.n || 0) + Number(inflightRow?.n || 0);
}

export async function runImageGenerator(env, { maxPerRun = 2 } = {}) {
  const usedToday = await getTodayUsedCount(env);
  const quota = Math.max(0, Math.min(maxPerRun, DAILY_POSTING_CAP - usedToday));

  if (quota <= 0) {
    return [{ info: `Daily stock photo target reached (${usedToday}/${DAILY_POSTING_CAP}). Nothing queued this wave.` }];
  }

  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.title, pc.visual_spec, pc.qa_attempts, pc.image_attempts
       FROM topics t
       JOIN page_content pc ON pc.topic_id = t.id
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1
       ORDER BY (
         SELECT COUNT(*) FROM published_pages pp WHERE pp.board_slug = c.board_slug
       ) ASC,
       CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
       t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.WRITTEN, quota)
    .all();

  if (!pending || !pending.length) {
    return [{ info: `Nothing waiting for a stock photo this wave. Daily progress: ${usedToday}/${DAILY_POSTING_CAP}.` }];
  }

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await selectStockPhotoForTopic(env, topic);
      if (result.noStockMatch) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'no_stock_photo_found_flagged_for_review',
          providers: result.providers,
          errors: result.errors,
        });
        await logRun(env, 'image_generator', topic.id, 'ok', 'stock-only: no unused matching photo — queued for manual check');
      } else {
        summary.push({
          id: topic.id,
          title: topic.title,
          model: result.model,
          credit: result.credit,
          query: result.searchQuery,
          dimensions: `${PIN_WIDTH}x${PIN_HEIGHT}`,
          size_kb: result.sizeKb,
          storage: result.storage,
          image: [{ title: 'View fetched photo', url: `/image/${topic.id}`, snippet: result.credit }],
        });
        await logRun(env, 'image_generator', topic.id, 'ok', `${result.model} (${result.credit}), ${result.sizeKb}KB`);
      }
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'image_generator', err.message);
      summary.push({ id: topic.id, title: topic.title, error: err.message, stuck });
      await logRun(env, 'image_generator', topic.id, 'error', err.message);
    }
    await sleep(1200);
  }

  return summary;
}

async function getUsedStockUrls(env) {
  const { results } = await env.DB
    .prepare(`SELECT stock_photo_url FROM page_content WHERE stock_photo_url IS NOT NULL AND stock_photo_url != ''`)
    .all();
  return new Set((results || []).map((r) => r.stock_photo_url));
}

async function buildStockQuery(env, topic, species) {
  const fallbacks = CATEGORY_STOCK_FALLBACKS[topic.category_slug] || ['dog sleeping home', 'cat window home'];
  const defaultQuery = fallbacks[Number(topic.image_attempts || 0) % fallbacks.length];
  if (!env.GEMINI_API_KEY) return defaultQuery;

  try {
    const speciesHint = species === 'cat' ? 'cat or kitten' : species === 'dog' ? 'dog or puppy' : 'dog or cat';
    const queryResult = await askGeminiForJSON(
      env.GEMINI_API_KEY,
      `Write 1 short stock-photo search query (2 to 4 concrete visual words) for Pixabay to find a real vertical photo for this Apartment Paws article.

RULES:
- Must include the animal (${speciesHint}) plus 1-2 simple visible home nouns (e.g. "dog sleeping sofa", "senior dog bed floor", "cat sitting window", "dog eating bowl", "corgi living room rug").
- NEVER use abstract words like "odor", "quiet", "enrichment", "anxiety", "hair", "deposit", "joint", "comfort", "renter", or "protection" — Pixabay returns empty or unrelated photos for those.

Title: "${topic.title}"
Visual spec: ${topic.visual_spec || '(none)'}

Respond ONLY with JSON: {"query": "..."}`
    );
    if (typeof queryResult.query === 'string' && queryResult.query.trim().length >= 5) {
      const cleaned = queryResult.query
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .slice(0, 4)
        .join(' ');
      if (SPECIES_WORD_RE[species].test(cleaned)) {
        return cleaned;
      }
      return `${species === 'cat' ? 'cat' : 'dog'} ${cleaned}`.split(' ').slice(0, 4).join(' ');
    }
  } catch {
    // Keep proven category fallback query
  }
  return defaultQuery;
}

async function selectStockPhotoForTopic(env, topic) {
  const usedUrls = await getUsedStockUrls(env);
  const species = CATEGORY_SPECIES[topic.category_slug] || 'pet';
  const searchQuery = await buildStockQuery(env, topic, species);

  const attemptIdx = Number(topic.image_attempts || 0);
  const fallbackList = CATEGORY_STOCK_FALLBACKS[topic.category_slug] || ['dog sleeping home', 'cat window home'];
  const queriesToTry = [searchQuery, ...fallbackList.filter((q) => q !== searchQuery)];

  let pool = [];
  let activeQuery = searchQuery;
  let providers = [];
  const errors = [];

  for (const q of queriesToTry) {
    const res = await searchStockPhotos(env, q, {
      perPage: 20,
      excludedUrls: usedUrls,
      species,
    });
    providers = Array.from(new Set([...providers, ...res.providers]));
    errors.push(...res.errors);
    if (res.candidates.length) {
      pool = res.candidates;
      activeQuery = q;
      break;
    }
  }

  if (!pool.length) {
    await env.DB
      .prepare(`UPDATE topics SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(
        STATUS.NEEDS_MANUAL_CHECK,
        `No unused ${species} stock photo matched (${queriesToTry.join(', ')}) [${errors.join('; ') || '0 results'}]`,
        topic.id
      )
      .run();
    await enqueueForReview(env, topic.id);
    return { noStockMatch: true, providers, errors };
  }

  // Offset by image_attempts so QA retries always pick a fresh unused photo
  const offset = attemptIdx % pool.length;
  const ordered = pool.slice(offset).concat(pool.slice(0, offset));

  let chosen = null;
  let outputBytes = null;
  const downloadErrors = [];

  for (const candidate of ordered.slice(0, 5)) {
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
    .bind(`stock query: ${activeQuery}`, modelTag, stockUrl, chosen.credit, topic.id)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.QA_PENDING, topic.id)
    .run();

  return {
    searchQuery: activeQuery,
    credit: chosen.credit,
    sizeKb,
    model: modelTag,
    storage: saved.storage,
  };
}
