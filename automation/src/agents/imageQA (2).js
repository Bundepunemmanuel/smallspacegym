// Image QA — Agent 6 of 7
//
// For each 'qa_pending' topic (an image exists, not yet reviewed):
//  Uses a vision-capable Groq model (qwen/qwen3.8-27b — Groq's currently
//  documented vision model, same account/key as everything else) to judge
//  the generated image against FOUR things:
//   1. SUBJECT MATCH — does it actually show the specific thing the title
//      describes, not just a generic gym-ish room. This is the check that
//      didn't exist in the original plan — added after topic 203 (a
//      doorframe anchor) failed to render correctly three times running.
//   2. Garbled/illegible text or visible logos.
//   3. Visible personal info (address, mail, etc).
//   4. Realism — not an overly polished showroom, not dirty/neglected either.
//
// On failure: ONE automatic retry (sends the topic back to Image Generator
// by resetting status to 'written'). On a SECOND failure, stop retrying —
// some failures are a model limitation, not a prompt problem (topic 203's
// pattern), and retrying forever wastes generation calls for nothing. It
// gets flagged into the review queue instead, clearly marked as
// QA-failed, so a person decides rather than the pipeline looping blindly.
//
// A pass also lands in the review queue — this agent doesn't publish
// anything itself, it just decides what's worth a person's attention.

import { STATUS } from '../config.js';
import { logRun } from '../lib/log.js';
import { askGeminiVisionForJSON } from '../lib/gemini.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const VISION_MODEL = 'qwen/qwen3.8-27b';
const MAX_ATTEMPTS_BEFORE_HUMAN_FLAG = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runImageQA(env, { batchSize = 5 } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.title, t.category_slug, pc.image_base64, pc.image_prompt, pc.qa_attempts
       FROM topics t JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.status = ? ORDER BY t.id ASC LIMIT ?`
    )
    .bind(STATUS.QA_PENDING, batchSize)
    .all();

  const summary = [];

  for (const topic of pending) {
    try {
      const result = await qaOne(env, topic);
      summary.push({
        id: topic.id,
        title: topic.title,
        pass: result.pass,
        subject_match: result.subjectMatch,
        issues: result.issues.join('; ') || '(none)',
        reason: result.reason,
        outcome: result.outcome,
      });
      await logRun(env, 'image_qa', topic.id, 'ok', `${result.outcome}: ${result.reason}`);
    } catch (err) {
      summary.push({ id: topic.id, title: topic.title, error: err.message });
      await logRun(env, 'image_qa', topic.id, 'error', err.message);
    }
    // Vision calls are much heavier on Groq's input-token budget than text
    // calls (a full image costs thousands of tokens) — longer gap than the
    // other agents use, to avoid relying purely on reactive retries.
    await sleep(12000);
  }

  return summary;
}

async function qaOne(env, topic) {
  const systemPrompt = `You are Image QA for a Pinterest affiliate site about renter-safe, no-permanent-fixture small-space home gym setups. You are shown a generated photo and the page title it's meant to illustrate. Judge it against ALL of these:

1. SUBJECT MATCH — does the image actually show the SPECIFIC setup/mechanism named in the title, clearly and correctly? Not just "a gym-ish room" — the particular object described must be visible and depicted correctly. If it's missing, wrong, or ambiguous, this fails.
2. TEXT/LOGOS — any garbled, illegible, or nonsensical text, or any visible logo/brand name. Fails if present.
3. PERSONAL INFO — any visible street address, mail, name tag, or other identifying information. Fails if present.
4. REALISM — does it look like an authentic phone photo of a normal, lived-in apartment — not an overly polished showroom, and not dirty/neglected either. Fails if clearly either extreme.

Respond ONLY with JSON: {"pass": true|false, "subject_match": true|false, "issues": ["short phrase per issue found, empty array if none"], "reason": "one or two sentences explaining the overall verdict"}`;

  const userText = `Page title: "${topic.title}"
Category: ${topic.category_slug}
Original image-generation prompt: ${topic.image_prompt}

Judge the attached image against the criteria.`;

  const verdict = await askGroqVision(env.GROQ_API_KEY, systemPrompt, userText, topic.image_base64);

  const pass = verdict.pass === true;
  const subjectMatch = verdict.subject_match !== false;
  const issues = Array.isArray(verdict.issues) ? verdict.issues.filter((i) => typeof i === 'string') : [];
  const reason = typeof verdict.reason === 'string' ? verdict.reason : '(no reason given)';

  let outcome;

  if (pass) {
    outcome = 'passed_queued_for_review';
    await env.DB
      .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(`PASSED: ${reason}`, topic.id)
      .run();
    await env.DB
      .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(STATUS.QUEUED_FOR_REVIEW, topic.id)
      .run();
    await enqueueForReview(env, topic.id);
  } else {
    const newAttempts = (topic.qa_attempts || 0) + 1;
    await env.DB
      .prepare(`UPDATE page_content SET image_qa_notes = ?, qa_attempts = ?, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(`FAILED (attempt ${newAttempts}): ${reason}`, newAttempts, topic.id)
      .run();

    if (newAttempts < MAX_ATTEMPTS_BEFORE_HUMAN_FLAG) {
      outcome = 'failed_retrying';
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.WRITTEN, topic.id) // sends it back to Image Generator
        .run();
    } else {
      // About to flag to human — get Gemini's independent second opinion
      // first, using the same criteria. Two models agreeing is a much
      // stronger signal than Groq alone; disagreement gets surfaced to you
      // explicitly rather than silently resolved either way.
      let geminiVerdict;
      let geminiError = null;
      try {
        geminiVerdict = await getGeminiSecondOpinion(env, topic, systemPrompt, userText);
      } catch (err) {
        geminiError = err.message;
      }

      const geminiAgrees = geminiVerdict ? geminiVerdict.pass !== true : null; // true = also failed
      const finalStatus = geminiAgrees === false ? STATUS.QA_DISPUTED : STATUS.QA_FAILED;
      outcome = geminiAgrees === false ? 'disputed_flagged_for_human' : 'failed_flagged_for_human';

      const combinedNotes = [
        `GROQ FAILED (attempt ${newAttempts}): ${reason}`,
        geminiError
          ? `GEMINI: second opinion unavailable (${geminiError})`
          : geminiAgrees
          ? `GEMINI AGREES (fail): ${geminiVerdict.reason}`
          : `GEMINI DISAGREES (pass): ${geminiVerdict.reason}`,
      ].join('\n');

      await env.DB
        .prepare(`UPDATE page_content SET image_qa_notes = ? WHERE topic_id = ?`)
        .bind(combinedNotes, topic.id)
        .run();
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(finalStatus, topic.id)
        .run();
      await enqueueForReview(env, topic.id);
    }
  }

  return { pass, subjectMatch, issues, reason, outcome };
}

async function getGeminiSecondOpinion(env, topic, groqSystemPrompt, groqUserText) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY not set');
  }
  const prompt = `${groqSystemPrompt}\n\n${groqUserText}`;
  const verdict = await askGeminiVisionForJSON(env.GEMINI_API_KEY, prompt, topic.image_base64);
  return {
    pass: verdict.pass === true,
    reason: typeof verdict.reason === 'string' ? verdict.reason : '(no reason given)',
  };
}

async function enqueueForReview(env, topicId) {
  await env.DB
    .prepare(
      `INSERT INTO review_queue (topic_id, decision, queued_at)
       VALUES (?, 'pending', datetime('now'))
       ON CONFLICT(topic_id) DO UPDATE SET decision = 'pending', queued_at = datetime('now'), decided_at = NULL`
    )
    .bind(topicId)
    .run();
}

// Vision calls hit a DIFFERENT Groq limit than text calls — input tokens
// per minute (ITPM), because sending a full image costs far more input
// tokens than plain text. Same fix as the earlier output-token rate limit:
// read the real wait time Groq tells us and retry, rather than failing.
async function fetchWithRateLimitRetry(url, options, maxRetries = 4) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);
    if (res.status !== 429) return res;

    const bodyText = await res.text();
    if (attempt === maxRetries) {
      return new Response(bodyText, { status: 429 });
    }

    const waitMatch = bodyText.match(/try again in ([\d.]+)s/i);
    const waitSeconds = waitMatch ? parseFloat(waitMatch[1]) : 10;
    await sleep((waitSeconds + 0.5) * 1000);
  }
}

async function askGroqVision(apiKey, systemPrompt, userText, imageBase64) {
  const res = await fetchWithRateLimitRetry(GROQ_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: VISION_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
          ],
        },
      ],
      temperature: 0.3,
      max_completion_tokens: 600,
    }),
  });

  if (!res.ok) {
    throw new Error(`Groq vision request failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content || '';
  if (!raw.trim()) {
    throw new Error(`Groq vision returned empty content (finish_reason: ${data.choices?.[0]?.finish_reason || 'unknown'})`);
  }

  const stripped = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(stripped);
  } catch (err) {
    throw new Error(`Groq vision returned non-JSON output: ${stripped.slice(0, 200)}`);
  }
}
