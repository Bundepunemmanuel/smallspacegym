// Shared Gemini helper. Used in two places, both chosen specifically to take
// load off Groq's tighter rate limits rather than competing with it:
//  1. Image QA's second opinion — only at the moment a topic would flag to
//     human review, not on every check.
//  2. Assembler's caption-promise verification — checking the pin caption's
//     implied promise against the actual page content.

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// Matches the model with real, already-active quota on the connected Gemini
// project (confirmed via that project's own usage dashboard, which showed
// live traffic on "Gemini 3.5 Flash Lite"). If this account's available
// model name differs, update this string to match.
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';

export async function askGeminiForJSON(apiKey, prompt) {
  return callGemini(apiKey, {
    contents: [{ parts: [{ text: prompt }] }],
  });
}

export async function askGeminiVisionForJSON(apiKey, prompt, imageBase64) {
  return callGemini(apiKey, {
    contents: [
      {
        parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: imageBase64 } }],
      },
    ],
  });
}

async function callGemini(apiKey, body) {
  const url = `${GEMINI_BASE_URL}/${GEMINI_MODEL}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...body,
      generationConfig: { response_mime_type: 'application/json' },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini request failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!raw.trim()) {
    throw new Error('Gemini returned empty content');
  }

  const stripped = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(stripped);
  } catch (err) {
    throw new Error(`Gemini returned non-JSON output: ${stripped.slice(0, 200)}`);
  }
}
