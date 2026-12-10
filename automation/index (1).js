// Entry point — wires routes to agents.

import { runTopicScout } from './agents/topicScout.js';
import { runViabilityChecker } from './agents/viabilityChecker.js';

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
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runTopicScout(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/run/viability-checker') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runViabilityChecker(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/debug/topics') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT id, category_slug, keyword, status, rejection_reason, source, created_at
             FROM topics ORDER BY id DESC LIMIT 40`
          )
          .all();
        return Response.json({ ok: true, topics: results });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/debug/status-counts') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(`SELECT status, COUNT(*) as n FROM topics GROUP BY status ORDER BY n DESC`)
          .all();
        return Response.json({ ok: true, status_counts: results });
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

function checkOpsPassword(request, env) {
  if (!env.REVIEW_DASHBOARD_PASSWORD) return false;
  const headerVal = request.headers.get('x-ops-password');
  const url = new URL(request.url);
  const queryVal = url.searchParams.get('password');
  return headerVal === env.REVIEW_DASHBOARD_PASSWORD || queryVal === env.REVIEW_DASHBOARD_PASSWORD;
}
