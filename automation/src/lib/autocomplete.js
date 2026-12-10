// Best-effort search-demand signal via Google's public, UNDOCUMENTED
// autocomplete endpoint. This is not an official API — no key, no SLA, and
// it can rate-limit, block, or change shape with no notice (especially
// likely from a datacenter IP, which is what Cloudflare Workers uses).
//
// Callers MUST treat a failure or empty result as "no signal available",
// never as proof of low demand, and never let it throw past this file —
// the pipeline has to keep working even if Google blocks this entirely.

const SUGGEST_URL = 'https://suggestqueries.google.com/complete/search';

export async function getAutocompleteSuggestions(seedPhrase) {
  try {
    const url = `${SUGGEST_URL}?client=firefox&q=${encodeURIComponent(seedPhrase)}&hl=en&gl=us`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      },
    });

    if (!res.ok) {
      return { suggestions: [], blocked: true };
    }

    const data = await res.json();
    const suggestions = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
    return { suggestions, blocked: false };
  } catch (err) {
    // Network error, non-JSON response, blocked, whatever — just no signal.
    return { suggestions: [], blocked: true, error: err.message };
  }
}
