// Shared Groq chat helper with strict JSON object mode, bounded rate-limit
// retries, and schema validation helpers.

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';

export const GROQ_MODEL = 'openai/gpt-oss-120b';
const MIN_COMPLETION_TOKENS = 700;
const MAX_RETRY_WAIT_SECONDS = 30;

export async function askGroqForJSON(
  apiKey,
  { systemPrompt, userPrompt, temperature = 0.7, maxTokens = 1024, jsonMode = true }
) {
  const payload = {
    model: GROQ_MODEL,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature,
    max_completion_tokens: Math.max(maxTokens, MIN_COMPLETION_TOKENS),
    reasoning_effort: 'low',
    reasoning_format: 'hidden',
    ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
  };

  let res = await fetchWithRateLimitRetry(GROQ_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  // Fallback once if the endpoint/model rejects response_format
  if (!res.ok && res.status === 400 && jsonMode) {
    const errText = await res.text();
    if (/response_format|json_object/i.test(errText)) {
      delete payload.response_format;
      res = await fetchWithRateLimitRetry(GROQ_CHAT_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } else {
      throw new Error(`Groq request failed: 400 ${errText}`);
    }
  }

  if (!res.ok) {
    throw new Error(`Groq request failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content || '';

  if (!raw.trim()) {
    const finishReason = data.choices?.[0]?.finish_reason || 'unknown';
    throw new Error(
      `Groq returned empty content (finish_reason: ${finishReason}) — likely ran out of ` +
      `completion tokens on reasoning. Raw response: ${JSON.stringify(data).slice(0, 300)}`
    );
  }

  return parseJSONLoose(raw);
}

// Bounded retry for 429s and transient 502/503/504 errors.
export async function fetchWithRateLimitRetry(url, options, maxRetries = 4) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);
    if (res.status !== 429 && res.status !== 502 && res.status !== 503 && res.status !== 504) {
      return res;
    }

    const bodyText = await res.text();
    if (attempt === maxRetries) {
      return new Response(bodyText, { status: res.status });
    }

    const waitMatch = bodyText.match(/try again in ([\d.]+)s/i);
    const parsedWait = waitMatch ? parseFloat(waitMatch[1]) : Math.min(4 * (attempt + 1), 15);
    const waitSeconds = Math.min(parsedWait + 0.5, MAX_RETRY_WAIT_SECONDS);
    await sleep(waitSeconds * 1000);
  }
}

export function parseJSONLoose(text) {
  const stripped = String(text || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/, '')
    .replace(/```$/, '')
    .trim();
  try {
    return JSON.parse(stripped);
  } catch {
    // Attempt extracting the first JSON object/array block if stray text slipped in
    const objStart = stripped.indexOf('{');
    const objEnd = stripped.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(stripped.slice(objStart, objEnd + 1));
      } catch {
        // fall through
      }
    }
    throw new Error(`Groq returned non-JSON output: ${stripped.slice(0, 200)}`);
  }
}

export function requirePlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} expected a JSON object`);
  }
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
