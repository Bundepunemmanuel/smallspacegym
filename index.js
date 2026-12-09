// Entry point — wires routes to agents. /health stays from step 1;
// /run/topic-scout and /debug/topics are new for step 2.

import { runTopicScout } from './agents/topicScout.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      try {
        const categories = await env.DB
          .prepare('SELECT slug, validated FROM categories ORDER BY slug')
          .all();
        const topicCount = await env.DB
          .prepare('SELECT COUNT(*) as n FROM topics')
          .first();

        return Response.json({
          ok: true,
          db_connected: true,
          categories: categories.results,
          seeded_topics: topicCount.n,
          secrets_present: {
            GITHUB_PAT: Boolean(env.GITHUB_PAT),
            EXA_API_KEY: Boolean(env.EXA_API_KEY),
            GROQ_API_KEY: Boolean(env.GROQ_API_KEY),
          },
        });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/run/topic-scout') {
      if (!checkOpsPassword(request, env)) {
        return new Response('Unauthorized', { status: 401 });
      }
      try {
        const summary = await runTopicScout(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/debug/topics') {
      if (!checkOpsPassword(request, env)) {
        return new Response('Unauthorized', { status: 401 });
      }
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT id, category_slug, keyword, status, source, created_at
             FROM topics ORDER BY id DESC LIMIT 30`
          )
          .all();
        return Response.json({ ok: true, topics: results });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    return new Response(
      'Small Space Gym automation Worker is running. Try /health.',
      { status: 200 }
    );
  },

  async scheduled(event, env, ctx) {
    // Full agent chain gets wired in here once all 7 agents exist.
    console.log('Scheduled run triggered at', new Date(event.scheduledTime).toISOString());
  },
};

// Simple shared-secret gate for manual-trigger routes, reusing the same
// password you set for the review dashboard. Accepts either a header
// (x-ops-password) or a ?password= query param, since a phone browser can't
// easily set custom headers — query param is fine for your own testing, just
// don't share these URLs since the password would be visible in them.
function checkOpsPassword(request, env) {
  if (!env.REVIEW_DASHBOARD_PASSWORD) return false;
  const headerVal = request.headers.get('x-ops-password');
  const url = new URL(request.url);
  const queryVal = url.searchParams.get('password');
  return headerVal === env.REVIEW_DASHBOARD_PASSWORD || queryVal === env.REVIEW_DASHBOARD_PASSWORD;
}
