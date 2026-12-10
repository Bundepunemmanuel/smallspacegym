// Shared Groq chat helper. Every agent that asks Groq for a JSON verdict or
// JSON array goes through here, so the model name and parsing logic only
// live in one place.

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';

// llama-3.3-70b-versatile and llama-3.1-8b-instant were deprecated and shut
// down by Groq in August 2026. openai/gpt-oss-120b is their recommended
// replacement as of this build — check console.groq.com/docs/models if any
// agent starts erroring with a model-not-found response.
export const GROQ_MODEL = 'openai/gpt-oss-120b';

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
      max_tokens: maxTokens,
    }),
  });

  if (!res.ok) {
    throw new Error(`Groq request failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content || '';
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
