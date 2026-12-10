// Entry point — wires routes to agents, plus a simple cookie-based ops
// dashboard so the password only has to be entered once per browser.

import { runTopicScout } from './agents/topicScout.js';
import { runViabilityChecker } from './agents/viabilityChecker.js';

const SESSION_COOKIE = 'sgym_ops_session';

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

    // --- Dashboard: login form + buttons, auth via cookie after first login ---
    if (url.pathname === '/dashboard') {
      if (!checkOpsPassword(request, env)) {
        return htmlResponse(renderLoginPage(false));
      }
      return htmlResponse(renderDashboardPage());
    }

    if (url.pathname === '/dashboard/login' && request.method === 'POST') {
      const form = await request.formData();
      const password = form.get('password');
      if (password && password === env.REVIEW_DASHBOARD_PASSWORD) {
        const headers = new Headers({ Location: '/dashboard' });
        headers.append(
          'Set-Cookie',
          `${SESSION_COOKIE}=${encodeURIComponent(password)}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`
        );
        return new Response(null, { status: 302, headers });
      }
      return htmlResponse(renderLoginPage(true), 401);
    }

    // --- Agent triggers + debug routes (now also accept the dashboard's cookie) ---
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
      'Small Space Gym automation Worker is running. Try /dashboard.',
      { status: 200 }
    );
  },

  async scheduled(event, env, ctx) {
    console.log('Scheduled run triggered at', new Date(event.scheduledTime).toISOString());
  },
};

function checkOpsPassword(request, env) {
  if (!env.REVIEW_DASHBOARD_PASSWORD) return false;
  const headerVal = request.headers.get('x-ops-password');
  const url = new URL(request.url);
  const queryVal = url.searchParams.get('password');
  const cookieVal = getCookie(request, SESSION_COOKIE);
  return (
    headerVal === env.REVIEW_DASHBOARD_PASSWORD ||
    queryVal === env.REVIEW_DASHBOARD_PASSWORD ||
    cookieVal === env.REVIEW_DASHBOARD_PASSWORD
  );
}

function getCookie(request, name) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const match = cookieHeader.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function htmlResponse(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function renderLoginPage(wrongPassword) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Small Space Gym — Ops Login</title>
<style>
  body { font-family: -apple-system, sans-serif; max-width: 400px; margin: 60px auto; padding: 0 20px; }
  input { width: 100%; padding: 12px; font-size: 16px; margin: 8px 0; box-sizing: border-box; }
  button { width: 100%; padding: 12px; font-size: 16px; background: #222; color: #fff; border: none; border-radius: 6px; margin-top: 8px; }
  .error { color: #c00; margin-top: 8px; }
</style>
</head>
<body>
  <h2>Small Space Gym — Ops</h2>
  <form method="POST" action="/dashboard/login">
    <input type="password" name="password" placeholder="Password" autofocus required>
    <button type="submit">Log in</button>
  </form>
  ${wrongPassword ? `<p class="error">Wrong password.</p>` : ''}
</body>
</html>`;
}

function renderDashboardPage() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Small Space Gym — Dashboard</title>
<style>
  body { font-family: -apple-system, sans-serif; max-width: 500px; margin: 40px auto; padding: 0 20px; }
  h2 { margin-bottom: 4px; }
  .section { margin: 24px 0; }
  a.button { display: block; padding: 14px; margin: 8px 0; background: #222; color: #fff; text-decoration: none; border-radius: 6px; text-align: center; }
  a.button.secondary { background: #eee; color: #222; }
</style>
</head>
<body>
  <h2>Small Space Gym — Ops Dashboard</h2>
  <div class="section">
    <strong>Run agents</strong>
    <a class="button" href="/run/topic-scout">Run Topic Scout</a>
    <a class="button" href="/run/viability-checker">Run Viability Checker</a>
  </div>
  <div class="section">
    <strong>Inspect data</strong>
    <a class="button secondary" href="/debug/status-counts">Status counts</a>
    <a class="button secondary" href="/debug/topics">Recent topics</a>
    <a class="button secondary" href="/health">Health check</a>
  </div>
</body>
</html>`;
}
