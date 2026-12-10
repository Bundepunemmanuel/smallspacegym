// Shared Groq chat helper. Every agent that asks Groq for a JSON verdict or
// JSON array goes through here, so the model name and parsing logic only
// live in one place.

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';

// llama-3.3-70b-versatile and llama-3.1-8b-instant were deprecated and shut
// down by Groq in August 2026. openai/gpt-oss-120b is their recommended
// replacement as of this build — check console.groq.com/docs/models if any
// agent starts erroring with a model-not-found response.
//
// IMPORTANT: gpt-oss-120b is a REASONING model — it spends tokens on hidden
// "thinking" before writing its actual answer, and those reasoning tokens
// count against the same completion-token budget. A low max_completion_tokens
// (we originally used 60-300) can get fully consumed by reasoning, leaving
// zero tokens for the real JSON output — that showed up as "Groq returned
// non-JSON output: " with nothing after it. Fixed here with:
//   - reasoning_effort: 'low'   → minimizes how much it reasons
//   - reasoning_format: 'hidden' → strips reasoning out of the response
//   - a generous token floor, regardless of what a caller requests
export const GROQ_MODEL = 'openai/gpt-oss-120b';
const MIN_COMPLETION_TOKENS = 700;

export async function askGroqForJSON(apiKey, { systemPrompt, userPrompt, temperature = 0.7, maxTokens = 1024 }) {
  const res = await fetch(GROQ_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature,
      max_completion_tokens: Math.max(maxTokens, MIN_COMPLETION_TOKENS),
      reasoning_effort: 'low',
      reasoning_format: 'hidden',
    }),
  });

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

function parseJSONLoose(text) {
  const stripped = text
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/, '')
    .replace(/```$/, '')
    .trim();
  try {
    return JSON.parse(stripped);
  } catch (err) {
    throw new Error(`Groq returned non-JSON output: ${stripped.slice(0, 200)}`);
  }
}
