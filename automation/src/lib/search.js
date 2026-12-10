// Shared web search: tries Exa first, falls back to Tavily if Exa errors
// (e.g. "exceeded your credits limit"). Used by any agent that needs to
// research the live web — Topic Scout, Viability Checker, Claims Checker.

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';

// Returns { results: [{ title, url, highlight }], provider: 'exa' | 'tavily' }
export async function webSearch(env, query, numResults = 8) {
  if (env.EXA_API_KEY) {
    try {
      const results = await searchExa(env.EXA_API_KEY, query, numResults);
      return { results, provider: 'exa' };
    } catch (exaErr) {
      if (!env.TAVILY_API_KEY) throw exaErr;
      // fall through to Tavily
    }
  }
  if (env.TAVILY_API_KEY) {
    const results = await searchTavily(env.TAVILY_API_KEY, query, numResults);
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
  }));
}

async function searchTavily(apiKey, query, numResults) {
  const res = await fetch(TAVILY_SEARCH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic', // 1 credit/call — keep free-tier usage low
      max_results: numResults,
    }),
  });

  if (!res.ok) {
    throw new Error(`Tavily search failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return (data.results || []).map((r) => ({
    title: r.title,
    url: r.url,
    highlight: (r.content || '').slice(0, 300),
  }));
}

export function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}
