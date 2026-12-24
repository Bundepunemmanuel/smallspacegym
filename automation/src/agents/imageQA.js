// Image QA — Agent 6 of 7
// Upgrades:
//  - BLIND evaluation: NEVER sends image_prompt to the judge (prevents anchoring bias)
//  - Evaluates strictly from pixels + title + visual_spec + category hard rules
//  - Computes final pass/fail IN CODE from explicit boolean gates so the model
//    cannot say pass:true while also reporting bad physics/text/UI bars
//  - Sends retry-exhausted topics to Gemini for an independent blind second opinion

import { STATUS, CATEGORY_VISUAL_FAIL_RULES } from '../config.js';
import { logRun } from '../lib/log.js';
import { askGeminiVisionForJSON } from '../lib/gemini.js';
import { fetchWithRateLimitRetry, parseJSONLoose, requirePlainObject } from '../lib/groq.js';
import { loadImageBase64 } from '../lib/storage.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const VISION_MODEL = 'qwen/qwen3.8-27b';
const MAX_ATTEMPTS_BEFORE_HUMAN_FLAG = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runImageQA(env, { batchSize = 5 } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.title, t.category_slug, pc.visual_spec, pc.qa_attempts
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
        gates: result.gates,
        issues: result.issues.join('; ') || '(none)',
        reason: result.reason,
        outcome: result.outcome,
      });
      await logRun(env, 'image_qa', topic.id, 'ok', `${result.outcome}: ${result.reason}`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'image_qa', err.message);
      summary.push({ id: topic.id, title: topic.title, error: err.message, stuck });
      await logRun(env, 'image_qa', topic.id, 'error', err.message);
    }
    await sleep(12000);
  }

  return summary;
}

// Strict code-side verdict — model cannot contradict its own failure flags.
function evaluateVerdict(raw) {
  const v = requirePlainObject(raw, 'Image QA verdict');
  const subjectMatch = v.subject_match === true;
  const hasTextOrLogo = v.has_text_or_logo === true;
  const hasUiArtifacts = v.has_ui_artifacts === true;
  const hasBadPhysics = v.has_bad_physics === true;
  const hasForbiddenHardware = v.has_forbidden_hardware === true;
  const hasPersonalInfo = v.has_personal_info === true;

  const pass =
    subjectMatch &&
    !hasTextOrLogo &&
    !hasUiArtifacts &&
    !hasBadPhysics &&
    !hasForbiddenHardware &&
    !hasPersonalInfo &&
    v.pass === true;

  const issues = Array.isArray(v.issues) ? v.issues.filter((i) => typeof i === 'string' && i.trim()) : [];
  if (!subjectMatch && !issues.length) issues.push('subject_match=false');
  if (hasTextOrLogo) issues.push('visible text/logo/watermark');
  if (hasUiArtifacts) issues.push('phone UI or screenshot artifacts');
  if (hasBadPhysics) issues.push('impossible physics / floating or clipping objects');
  if (hasForbiddenHardware) issues.push('category-forbidden hardware (e.g. screws/flanges)');
  if (hasPersonalInfo) issues.push('visible personal info');

  return {
    pass,
    gates: {
      subject_match: subjectMatch,
      has_text_or_logo: hasTextOrLogo,
      has_ui_artifacts: hasUiArtifacts,
      has_bad_physics: hasBadPhysics,
      has_forbidden_hardware: hasForbiddenHardware,
      has_personal_info: hasPersonalInfo,
    },
    issues: Array.from(new Set(issues)),
    reason: typeof v.reason === 'string' && v.reason.trim() ? v.reason.trim() : '(no reason given)',
  };
}

async function qaOne(env, topic) {
  const imageBase64 = await loadImageBase64(env, topic.id, 'hero');
  if (!imageBase64) {
    throw new Error('No stored hero image found for QA');
  }

  const categoryRule = CATEGORY_VISUAL_FAIL_RULES[topic.category_slug] || '';
  const systemPrompt = `You are a strict, BLIND visual QA inspector for a renter-safe small-space home gym site. Judge ONLY what is actually visible in the pixels — ignore what the image might have tried to show.

Inspect ALL 6 hard gates honestly:
1. "subject_match" (true/false) — Is the SPECIFIC setup described in the title and visual specification clearly visible and mechanically accurate? If ambiguous, wrong object, or missing, return false.
2. "has_forbidden_hardware" (true/false) — Check this category rule strictly: ${categoryRule} Return true if violated.
3. "has_text_or_logo" (true/false) — Any readable or garbled text, book titles, bottle labels, brand names, logos, or watermarks anywhere in the image.
4. "has_ui_artifacts" (true/false) — Any smartphone home bar, status bar, camera overlay, black border, or screenshot UI chrome.
5. "has_bad_physics" (true/false) — Any floating objects, bottles hanging from coat hangers, equipment clipping through furniture/mattresses, bent/warped tubing, or impossible geometry.
6. "has_personal_info" (true/false) — Any visible street address, mail, or personal details.

Set "pass": true ONLY if subject_match is true and ALL 5 negative gates (has_*) are false.

Respond ONLY with JSON:
{
  "pass": true|false,
  "subject_match": true|false,
  "has_forbidden_hardware": true|false,
  "has_text_or_logo": true|false,
  "has_ui_artifacts": true|false,
  "has_bad_physics": true|false,
  "has_personal_info": true|false,
  "issues": ["short phrase per problem, empty if clean"],
  "reason": "1-2 sentences describing what is literally in the pixels"
}`;

  // Intentionally NO image_prompt passed here (blind review).
  const userText = `Expected title: "${topic.title}"
Category: ${topic.category_slug}
Expected physical setup: ${topic.visual_spec || '(derive from title)'}

Inspect the pixels carefully and report every flaw.`;

  const groqRaw = await askGroqVision(env.GROQ_API_KEY, systemPrompt, userText, imageBase64);
  const verdict = evaluateVerdict(groqRaw);

  let outcome;
  if (verdict.pass) {
    const autoApprove = String(env.AUTO_APPROVE_QA_PASSED || 'false').toLowerCase() === 'true';

    if (autoApprove) {
      // Hands-free safety gate: require independent Gemini blind confirmation
      // before auto-approving to publish without a human click.
      let geminiVerdict = null;
      let geminiError = null;
      try {
        geminiVerdict = await getGeminiSecondOpinion(env, systemPrompt, userText, imageBase64);
      } catch (err) {
        geminiError = err.message;
      }

      if (geminiVerdict && geminiVerdict.pass) {
        outcome = 'passed_auto_approved';
        await env.DB
          .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
          .bind(`AUTO-APPROVED (Groq + Gemini blind pass): ${verdict.reason}`, topic.id)
          .run();
        await env.DB
          .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
          .bind(STATUS.APPROVED, topic.id)
          .run();
      } else {
        outcome = geminiError ? 'passed_groq_gemini_unavailable_queued' : 'disputed_flagged_for_human';
        const status = geminiError ? STATUS.QUEUED_FOR_REVIEW : STATUS.QA_DISPUTED;
        const note = geminiError
          ? `GROQ PASSED, GEMINI UNAVAILABLE (${geminiError}) — queued for review.`
          : `GROQ PASSED, GEMINI FAILED: ${geminiVerdict.issues.join('; ')} — ${geminiVerdict.reason}`;
        await env.DB
          .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
          .bind(note, topic.id)
          .run();
        await env.DB
          .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
          .bind(status, topic.id)
          .run();
        await enqueueForReview(env, topic.id);
      }
    } else {
      outcome = 'passed_queued_for_review';
      await env.DB
        .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
        .bind(`PASSED (blind): ${verdict.reason}`, topic.id)
        .run();
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.QUEUED_FOR_REVIEW, topic.id)
        .run();
      await enqueueForReview(env, topic.id);
    }
  } else {
    const newAttempts = (topic.qa_attempts || 0) + 1;
    await env.DB
      .prepare(`UPDATE page_content SET image_qa_notes = ?, qa_attempts = ?, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(`FAILED (attempt ${newAttempts}): ${verdict.issues.join('; ')} — ${verdict.reason}`, newAttempts, topic.id)
      .run();

    if (newAttempts < MAX_ATTEMPTS_BEFORE_HUMAN_FLAG) {
      outcome = 'failed_retrying';
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.WRITTEN, topic.id) // back to Image Generator (klein-9b by default; flux-2-dev only if requested)
        .run();
    } else {
      let geminiVerdict = null;
      let geminiError = null;
      try {
        geminiVerdict = await getGeminiSecondOpinion(env, systemPrompt, userText, imageBase64);
      } catch (err) {
        geminiError = err.message;
      }

      const geminiAlsoFailed = geminiVerdict ? !geminiVerdict.pass : null;
      const finalStatus = geminiAlsoFailed === false ? STATUS.QA_DISPUTED : STATUS.QA_FAILED;
      outcome = geminiAlsoFailed === false ? 'disputed_flagged_for_human' : 'failed_flagged_for_human';

      const combinedNotes = [
        `GROQ FAILED (attempt ${newAttempts}): ${verdict.issues.join('; ')} — ${verdict.reason}`,
        geminiError
          ? `GEMINI: second opinion unavailable (${geminiError})`
          : geminiAlsoFailed
          ? `GEMINI AGREES (fail): ${geminiVerdict.issues.join('; ')} — ${geminiVerdict.reason}`
          : `GEMINI DISAGREES (pass): ${geminiVerdict.reason}`,
      ].join('\n');

      await env.DB
        .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
        .bind(combinedNotes, topic.id)
        .run();
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(finalStatus, topic.id)
        .run();
      await enqueueForReview(env, topic.id);
    }
  }

  return {
    pass: verdict.pass,
    gates: verdict.gates,
    issues: verdict.issues,
    reason: verdict.reason,
    outcome,
  };
}

async function getGeminiSecondOpinion(env, systemPrompt, userText, imageBase64) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY not set');
  }
  const raw = await askGeminiVisionForJSON(env.GEMINI_API_KEY, `${systemPrompt}\n\n${userText}`, imageBase64);
  return evaluateVerdict(raw);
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
      temperature: 0.1,
      max_completion_tokens: 700,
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

  return parseJSONLoose(raw);
}
