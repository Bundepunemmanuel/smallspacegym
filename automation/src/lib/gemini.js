// Shared Gemini helper with bounded retries for transient 429/5xx errors.

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function callGemini(apiKey, body, maxRetries = 3) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY not set');
  }
  const url = `${GEMINI_BASE_URL}/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...body,
        generationConfig: { response_mime_type: 'application/json' },
      }),
    });

    if ((res.status === 429 || res.status === 503 || res.status === 502) && attempt < maxRetries) {
      await sleep((attempt + 1) * 3000);
      continue;
    }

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
    } catch {
      throw new Error(`Gemini returned non-JSON output: ${stripped.slice(0, 200)}`);
    }
  }
}
