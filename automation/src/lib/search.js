// Shared web search: tries Exa first, falls back to Tavily if Exa errors.
// Also returns image URLs when the provider supplies them so Image Generator
// can optionally use a real product reference photo.

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';

// Returns { results: [{ title, url, highlight, image }], provider: 'exa' | 'tavily' }
export async function webSearch(env, query, numResults = 8, { includeImages = false } = {}) {
  if (env.EXA_API_KEY) {
    try {
      const results = await searchExa(env.EXA_API_KEY, query, numResults);
      return { results, provider: 'exa' };
    } catch (exaErr) {
      if (!env.TAVILY_API_KEY) throw exaErr;
    }
  }
  if (env.TAVILY_API_KEY) {
    const results = await searchTavily(env.TAVILY_API_KEY, query, numResults, includeImages);
    return { results, provider: 'tavily' };
  }
  throw new Error('No search provider available — set EXA_API_KEY and/or TAVILY_API_KEY');
}

async function searchExa(apiKey, query, numResults) {
  const res = await fetch(EXA_SEARCH_URL, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      numResults,
      contents: {
        highlights: { query, maxCharacters: 300 },
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Exa search failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return (data.results || []).map((r) => ({
    title: r.title,
    url: r.url,
    highlight: Array.isArray(r.highlights) ? r.highlights.join(' ') : '',
    image: typeof r.image === 'string' && r.image.startsWith('https://') ? r.image : null,
  }));
}

async function searchTavily(apiKey, query, numResults, includeImages) {
  const res = await fetch(TAVILY_SEARCH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic',
      max_results: numResults,
      include_images: includeImages,
    }),
  });

  if (!res.ok) {
    throw new Error(`Tavily search failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const images = Array.isArray(data.images) ? data.images : [];
  return (data.results || []).map((r, idx) => ({
    title: r.title,
    url: r.url,
    highlight: (r.content || '').slice(0, 300),
    image: typeof images[idx] === 'string' && images[idx].startsWith('https://') ? images[idx] : null,
  }));
}

export function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}
