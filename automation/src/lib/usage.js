// Daily Cloudflare Workers AI Neuron budget tracker + stuck-topic recovery.
// Keeps the pipeline inside the 10,000 free Neurons/day pool and prevents any
// failing topic from silently looping forever.

import {
  NEURON_DAILY_LIMIT,
  NEURON_SAFETY_MARGIN,
  MODEL_IMAGE_PRIMARY,
  MODEL_IMAGE_FALLBACK,
  STATUS,
} from '../config.js';

export const MAX_TOPIC_ERRORS_BEFORE_STUCK = 2;

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

// Estimated Workers AI Neuron cost per generation:
// - flux-2-klein-9b: 1,363.64 Neurons for first 1 MP + 181.82 per extra MP + 181.82 per input image MP
// - flux-2-dev: 37.50 Neurons per 512x512 output tile per step + 18.75 per 512x512 input tile per step
export function estimateImageNeurons(model, width, height, { steps = 20, hasRefImage = false } = {}) {
  if (model === MODEL_IMAGE_PRIMARY) {
    const mp = (width * height) / (1024 * 1024);
    const base = mp <= 1 ? 1363.64 : 1363.64 + (mp - 1) * 181.82;
    const refCost = hasRefImage ? 181.82 : 0;
    return Math.ceil(base + refCost);
  }
  if (model === MODEL_IMAGE_FALLBACK) {
    const outTiles = Math.ceil(width / 512) * Math.ceil(height / 512);
    const inTiles = hasRefImage ? 1 : 0;
    return Math.ceil((outTiles * 37.5 + inTiles * 18.75) * steps);
  }
  return 500;
}

export async function getDailyNeurons(env) {
  const day = todayUtc();
  try {
    const row = await env.DB
      .prepare(`SELECT COALESCE(SUM(neurons), 0) AS total FROM daily_usage WHERE day = ?`)
      .bind(day)
      .first();
    return Number(row?.total || 0);
  } catch {
    return 0;
  }
}

export async function canAffordNeurons(env, needed) {
  const used = await getDailyNeurons(env);
  return used + needed <= NEURON_DAILY_LIMIT - NEURON_SAFETY_MARGIN;
}

export async function recordNeurons(env, model, neurons) {
  const day = todayUtc();
  try {
    await env.DB
      .prepare(
        `INSERT INTO daily_usage (day, model, calls, neurons)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(day, model) DO UPDATE SET
           calls = calls + 1,
           neurons = neurons + excluded.neurons`
      )
      .bind(day, model, neurons)
      .run();
  } catch (err) {
    console.warn('Failed to record neuron usage:', err.message);
  }
}

export async function getUsageBreakdown(env) {
  const day = todayUtc();
  try {
    const { results } = await env.DB
      .prepare(`SELECT model, calls, ROUND(neurons, 1) AS neurons FROM daily_usage WHERE day = ? ORDER BY neurons DESC`)
      .bind(day)
      .all();
    const total = results.reduce((acc, r) => acc + Number(r.neurons || 0), 0);
    return {
      day,
      total_neurons: Math.round(total),
      daily_limit: NEURON_DAILY_LIMIT,
      remaining_neurons: Math.max(0, Math.round(NEURON_DAILY_LIMIT - total)),
      models: results,
    };
  } catch (err) {
    return { day, error: err.message, total_neurons: 0, daily_limit: NEURON_DAILY_LIMIT, models: [] };
  }
}

export async function enqueueForReview(env, topicId) {
  await env.DB
    .prepare(
      `INSERT INTO review_queue (topic_id, decision, queued_at)
       VALUES (?, 'pending', datetime('now'))
       ON CONFLICT(topic_id) DO UPDATE SET decision = 'pending', queued_at = datetime('now'), decided_at = NULL`
    )
    .bind(topicId)
    .run();
}

export async function recordTopicError(env, topicId, agentName, message) {
  const shortMsg = String(message || 'Unknown error').slice(0, 500);
  try {
    await env.DB
      .prepare(
        `UPDATE topics
         SET error_count = COALESCE(error_count, 0) + 1,
             last_error = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(`[${agentName}] ${shortMsg}`, topicId)
      .run();

    const row = await env.DB
      .prepare(`SELECT error_count FROM topics WHERE id = ?`)
      .bind(topicId)
      .first();

    if (row && Number(row.error_count) >= MAX_TOPIC_ERRORS_BEFORE_STUCK) {
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.ERROR_STUCK, topicId)
        .run();
      await enqueueForReview(env, topicId);
      return true;
    }
  } catch (err) {
    console.warn('Failed to record topic error:', err.message);
  }
  return false;
}
