// Entry point — wires routes to agents, plus a simple cookie-based ops
// dashboard so the password only has to be entered once per browser.

import { runTopicScout } from './agents/topicScout.js';
import { runViabilityChecker } from './agents/viabilityChecker.js';
import { runWriter } from './agents/writer.js';
import { runImageGenerator } from './agents/imageGenerator.js';
import { runImageQA } from './agents/imageQA.js';
import { runCategoryAudit } from './agents/categoryAudit.js';
import { runAssembler } from './agents/assembler.js';
import { renderFeedXml } from './lib/feed.js';
import { STATUS } from './config.js';

const SESSION_COOKIE = 'sgym_ops_session';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // PUBLIC — no auth. Pinterest's crawler fetches these directly and
    // can't log into the dashboard. Must stay ahead of every auth check.
    if (url.pathname.startsWith('/feed/') && url.pathname.endsWith('.xml')) {
      const boardSlug = url.pathname.slice('/feed/'.length, -'.xml'.length);
      try {
        const xml = await renderFeedXml(env, boardSlug);
        if (!xml) return new Response('Unknown board', { status: 404 });
        return new Response(xml, { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } });
      } catch (err) {
        return new Response('Feed generation error: ' + err.message, { status: 500 });
      }
    }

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

    if (url.pathname === '/run/writer') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runWriter(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/run/image-generator') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runImageGenerator(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/run/image-qa') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runImageQA(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/run/assembler') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runAssembler(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/run/category-audit') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const summary = await runCategoryAudit(env);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // Review Queue — lists anything waiting on a human decision (QA passes
    // AND repeat QA failures alike, so nothing gets silently stuck).
    if (url.pathname === '/review-queue' && request.method === 'GET') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT t.id, t.title, t.category_slug, t.status,
                    pc.meta_description, pc.body_html, pc.image_qa_notes, pc.qa_attempts
             FROM review_queue rq
             JOIN topics t ON t.id = rq.topic_id
             JOIN page_content pc ON pc.topic_id = t.id
             WHERE rq.decision = 'pending'
             ORDER BY rq.queued_at ASC`
          )
          .all();
        return Response.json({ ok: true, items: results });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/review-queue/decide' && request.method === 'POST') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const body = await request.json();
        const topicId = body.topic_id;
        const decision = body.decision;
        if (!topicId || !['approved', 'rejected'].includes(decision)) {
          return Response.json({ ok: false, error: 'topic_id and a valid decision are required' }, { status: 400 });
        }
        const newStatus = decision === 'approved' ? STATUS.APPROVED : STATUS.REJECTED_BY_HUMAN;
        await env.DB
          .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
          .bind(newStatus, topicId)
          .run();
        await env.DB
          .prepare(`UPDATE review_queue SET decision = ?, decided_at = datetime('now') WHERE topic_id = ?`)
          .bind(decision, topicId)
          .run();
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // Serves a stored image directly (not JSON) — this is what the "View
    // generated image" links in the dashboard table point to.
    if (url.pathname.startsWith('/image/')) {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      const topicId = url.pathname.split('/image/')[1];
      try {
        const row = await env.DB
          .prepare(`SELECT image_base64 FROM page_content WHERE topic_id = ?`)
          .bind(topicId)
          .first();
        if (!row || !row.image_base64) {
          return new Response('No image stored for this topic', { status: 404 });
        }
        const binaryString = atob(row.image_base64);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
        return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });
      } catch (err) {
        return new Response('Error loading image: ' + err.message, { status: 500 });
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

    if (url.pathname === '/debug/page-content') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT t.id, t.category_slug, t.title, t.status, pc.body_html, pc.meta_description
             FROM page_content pc JOIN topics t ON t.id = pc.topic_id
             ORDER BY t.id DESC LIMIT 20`
          )
          .all();
        return Response.json({ ok: true, page_content: results });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/debug/feed-urls') {
      if (!checkOpsPassword(request, env)) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(`SELECT slug, name, board_slug, validated FROM categories ORDER BY board_slug`)
          .all();
        const feeds = results.map((c) => ({
          category: c.slug,
          board_name: c.name,
          validated: Boolean(c.validated),
          feed_url: `${url.origin}/feed/${c.board_slug}.xml`,
        }));
        return Response.json({ ok: true, feeds });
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
    // FIXED: running all 6 agents in one invocation hit a real wall —
    // they all share the same Groq per-minute token budget, so by the time
    // Viability Checker started, Topic Scout had already eaten into it,
    // triggering rate-limit retries that compounded stage over stage until
    // the whole invocation exceeded Cloudflare's 15-minute cron wall-time
    // cap and got killed mid-script (silently — no JS error to catch, since
    // it's an external termination, not a thrown exception). Every agent
    // has proven itself fine running ALONE in every manual test — chaining
    // them was the actual problem, not any individual step.
    //
    // Fix: separate cron schedules, 10 minutes apart (see wrangler.toml),
    // each running exactly one stage, so each gets a fresh Groq budget
    // instead of competing with the stage before it. event.cron tells us
    // which schedule fired.
    const cron = event.cron;
    // 4 schedules, not 5 — the "5 cron triggers" limit is PER ACCOUNT, not
    // per Worker, and other Workers on this account already use at least
    // one slot. Topic Scout and Viability Checker stay solo (the two
    // heaviest Groq users — pairing either of them risks recreating the
    // original compounding-delay failure). Writer+Image Generator were
    // already safely paired (separate providers). Image QA+Assembler is the
    // new pairing: Image QA is Groq-heavy (vision calls), but Assembler's
    // Groq use is small — capped at 8 calls/day by the posting cap, each
    // just a short caption — so the shared risk here is real but minor.
    const stepsBySchedule = {
      '0 13 * * *': ['topic_scout', () => runTopicScout(env)],
      '15 13 * * *': ['viability_checker', () => runViabilityChecker(env)],
      '30 13 * * *': [
        'writer_and_image_generator',
        async () => {
          const writerResult = await runWriter(env);
          const imageResult = await runImageGenerator(env);
          return { writer: writerResult, image_generator: imageResult };
        },
      ],
      '45 13 * * *': [
        'image_qa_and_assembler',
        async () => {
          // Assembler only ever touches status='approved' topics, which can
          // only exist if a person clicked Approve themselves — running it
          // on a schedule automates publishing AFTER that human decision,
          // it doesn't bypass it. The review gate is the Approve click itself.
          const qaResult = await runImageQA(env);
          const assemblerResult = await runAssembler(env);
          return { image_qa: qaResult, assembler: assemblerResult };
        },
      ],
    };

    const step = stepsBySchedule[cron];
    if (!step) {
      console.log('Scheduled: no matching step for cron', cron);
      return;
    }

    const [name, fn] = step;
    console.log(`Scheduled: ${name} started at`, new Date(event.scheduledTime).toISOString());
    try {
      const result = await fn();
      console.log(`Scheduled: ${name} ok —`, JSON.stringify(result).slice(0, 500));
    } catch (err) {
      console.log(`Scheduled: ${name} ERROR —`, err.message);
    }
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
  body { font-family: -apple-system, sans-serif; max-width: 700px; margin: 24px auto; padding: 0 16px; }
  h2 { margin-bottom: 4px; }
  .section { margin: 20px 0; }
  button.action { display: block; width: 100%; padding: 14px; margin: 8px 0; background: #222; color: #fff; border: none; border-radius: 6px; text-align: center; font-size: 15px; }
  button.action.secondary { background: #eee; color: #222; }
  button.action:disabled { opacity: 0.6; }
  #results { margin-top: 20px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; vertical-align: top; border-bottom: 1px solid #eee; }
  th { border-bottom: 1px solid #999; white-space: nowrap; }
  td { max-width: 260px; }
  ul.fields { padding-left: 18px; margin: 0 0 12px; font-size: 14px; }
  .tablewrap { overflow-x: auto; margin-bottom: 16px; }
  .err { color: #c00; }
  details summary { cursor: pointer; color: #555; font-size: 13px; }
  pre { white-space: pre-wrap; font-size: 11px; background: #f5f5f5; padding: 8px; border-radius: 6px; overflow-x: auto; }
</style>
</head>
<body>
  <h2>Small Space Gym — Ops Dashboard</h2>
  <div class="section">
    <strong>Run agents</strong>
    <button class="action" onclick="runAction('/run/topic-scout', this)">Run Topic Scout</button>
    <button class="action" onclick="runAction('/run/viability-checker', this)">Run Viability Checker</button>
    <button class="action" onclick="runAction('/run/writer', this)">Run Writer</button>
    <button class="action" onclick="runAction('/run/image-generator', this)">Run Image Generator</button>
    <button class="action" onclick="runAction('/run/image-qa', this)">Run Image QA</button>
    <button class="action" onclick="runAction('/run/assembler', this)">Run Assembler (publishes live)</button>
  </div>
  <div class="section">
    <strong>Review</strong>
    <button class="action" onclick="loadReviewQueue()">Review Queue</button>
  </div>
  <div class="section">
    <strong>Inspect data</strong>
    <button class="action secondary" onclick="runAction('/debug/feed-urls', this)">Feed URLs (for Pinterest setup)</button>
    <button class="action secondary" onclick="runAction('/debug/status-counts', this)">Status counts</button>
    <button class="action secondary" onclick="runAction('/debug/topics', this)">Recent topics</button>
    <button class="action secondary" onclick="runAction('/debug/page-content', this)">Written pages</button>
    <button class="action secondary" onclick="runAction('/health', this)">Health check</button>
  </div>
  <div class="section">
    <strong>One-time tasks</strong>
    <button class="action secondary" onclick="runAction('/run/category-audit', this)">Audit garage/basement/backyard</button>
  </div>
  <div id="results"></div>

<script>
// Makes any uncaught JS error visible directly on the page — no devtools
// access needed to debug this on a phone.
window.onerror = function (message, source, lineno, colno, error) {
  var el = document.createElement('div');
  el.style.cssText = 'background:#fee;color:#900;padding:10px;border:2px solid #900;margin-bottom:10px;font-size:13px;white-space:pre-wrap';
  el.textContent = 'JS ERROR: ' + message + ' (line ' + lineno + ')';
  document.body.insertBefore(el, document.body.firstChild);
};

// Generic renderer — works for ANY agent's output shape (current or future),
// as long as it's a flat-ish object with some array-of-results fields, which
// is the pattern every agent here follows. No per-agent UI code needed.

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// A "list of search-result-like objects" (anything with a .url on each item)
// gets rendered as real tappable links + snippet, not flattened to raw JSON
// text — this is what makes reality_evidence / saturation_evidence usable
// instead of an unreadable blob. Marked with __html so the table cell knows
// to output it raw instead of escaping it.
function isEvidenceList(value) {
  return Array.isArray(value) && value.length > 0 && typeof value[0] === 'object' && value[0] !== null && 'url' in value[0];
}

function evidenceListToHtml(results) {
  return results.map(function (r) {
    var title = escapeHtml(r.title || r.url || '');
    var url = escapeHtml(r.url || '#');
    var snippet = r.snippet
      ? '<br><span style="color:#666;font-size:12px">' + escapeHtml(r.snippet) + '</span>'
      : '';
    return '<div style="margin-bottom:8px"><a href="' + url + '" target="_blank" rel="noopener">' + title + '</a>' + snippet + '</div>';
  }).join('');
}

function flattenObj(obj, prefix) {
  prefix = prefix || '';
  var result = {};
  for (var key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    var value = obj[key];
    var newKey = prefix ? prefix + '.' + key : key;
    if (isEvidenceList(value)) {
      result[newKey] = { __html: evidenceListToHtml(value) };
    } else if (Array.isArray(value)) {
      result[newKey] = value.length && typeof value[0] === 'object'
        ? JSON.stringify(value)
        : value.join(', ');
    } else if (value !== null && typeof value === 'object') {
      Object.assign(result, flattenObj(value, newKey));
    } else {
      result[newKey] = value;
    }
  }
  return result;
}

function cellValue(v) {
  if (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, '__html')) return v.__html;
  return escapeHtml(v === undefined || v === null ? '' : v);
}

function renderArrayAsTable(arr) {
  if (!arr.length) return '<p>(empty)</p>';
  var flat = arr.map(function (item) { return flattenObj(item); });
  var allKeys = [];
  flat.forEach(function (o) {
    Object.keys(o).forEach(function (k) { if (allKeys.indexOf(k) === -1) allKeys.push(k); });
  });
  var html = '<div class="tablewrap"><table><tr>';
  allKeys.forEach(function (k) { html += '<th>' + escapeHtml(k) + '</th>'; });
  html += '</tr>';
  flat.forEach(function (row) {
    html += '<tr>';
    allKeys.forEach(function (k) {
      html += '<td>' + cellValue(row[k]) + '</td>';
    });
    html += '</tr>';
  });
  html += '</table></div>';
  return html;
}

function renderResult(data) {
  var arrays = {};
  var rest = {};
  for (var key in data) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    if (Array.isArray(data[key])) arrays[key] = data[key];
    else rest[key] = data[key];
  }

  var html = '';
  if (data.error) {
    html += '<p class="err">Error: ' + escapeHtml(data.error) + '</p>';
  }

  var flatRest = flattenObj(rest);
  var restKeys = Object.keys(flatRest);
  if (restKeys.length) {
    html += '<ul class="fields">';
    restKeys.forEach(function (k) {
      html += '<li><strong>' + escapeHtml(k) + ':</strong> ' + cellValue(flatRest[k]) + '</li>';
    });
    html += '</ul>';
  }

  for (var arrKey in arrays) {
    html += '<h4>' + escapeHtml(arrKey) + '</h4>' + renderArrayAsTable(arrays[arrKey]);
  }

  html += '<details><summary>Raw JSON</summary><pre>' + escapeHtml(JSON.stringify(data, null, 2)) + '</pre></details>';
  return html;
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, '&#39;');
}

async function loadReviewQueue() {
  var resultsDiv = document.getElementById('results');
  resultsDiv.innerHTML = '<p>Loading review queue…</p>';
  try {
    var res = await fetch('/review-queue', { credentials: 'same-origin' });
    var data = await res.json();
    if (data.error) {
      resultsDiv.innerHTML = '<p class="err">Error: ' + escapeHtml(data.error) + '</p>';
      return;
    }
    renderReviewQueue(data.items || []);
  } catch (err) {
    resultsDiv.innerHTML = '<p class="err">Request failed: ' + escapeHtml(err.message) + '</p>';
  }
}

function renderReviewQueue(items) {
  var resultsDiv = document.getElementById('results');
  if (!items.length) {
    resultsDiv.innerHTML = '<p>Nothing waiting for review right now.</p>';
    return;
  }
  var html = '';
  items.forEach(function (item) {
    var bodyText = (item.body_html || '').replace(/<[^>]+>/g, ' ');
    var badge;
    if (item.status === 'qa_failed') {
      badge = '<span style="color:#c00;font-weight:bold">QA FAILED ' + (item.qa_attempts || '') + 'x — needs your judgment</span>';
    } else if (item.status === 'qa_disputed') {
      badge = '<span style="color:#e67e22;font-weight:bold">QA DISPUTED — Groq and Gemini disagree, your call</span>';
    } else if (item.status === 'caption_mismatch') {
      badge = '<span style="color:#e67e22;font-weight:bold">CAPTION MISMATCH — promise does not match content</span>';
    } else {
      badge = '<span style="color:#080">QA passed</span>';
    }
    html += '<div style="border:1px solid #ddd;border-radius:8px;padding:12px;margin-bottom:16px">';
    html += '<img src="/image/' + item.id + '" style="width:100%;max-width:300px;border-radius:6px;display:block;margin-bottom:8px">';
    html += '<div style="margin-bottom:4px">' + badge + '</div>';
    html += '<h4 style="margin:4px 0">' + escapeHtml(item.title) + '</h4>';
    html += '<p style="font-size:13px;color:#555;margin:4px 0">' + escapeHtml(item.category_slug) + '</p>';
    html += '<p style="font-size:14px;margin:8px 0">' + escapeHtml(bodyText.slice(0, 300)) + (bodyText.length > 300 ? '…' : '') + '</p>';
    html += '<p style="font-size:13px;color:#555;font-style:italic">' + escapeHtml(item.meta_description || '') + '</p>';
    if (item.image_qa_notes) {
      html += '<p style="font-size:12px;color:#777">QA notes: ' + escapeHtml(item.image_qa_notes) + '</p>';
    }
    html += '<button class="action" style="width:auto;display:inline-block;padding:10px 20px;margin-right:8px" data-topic-id="' + item.id + '" data-decision="approved">Approve</button>';
    html += '<button class="action secondary" style="width:auto;display:inline-block;padding:10px 20px" data-topic-id="' + item.id + '" data-decision="rejected">Reject</button>';
    html += '</div>';
  });
  resultsDiv.innerHTML = html;
}

async function decideReview(topicId, decision) {
  try {
    await fetch('/review-queue/decide', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic_id: Number(topicId), decision: decision }),
    });
    loadReviewQueue(); // refresh the list so the decided item drops off
  } catch (err) {
    alert('Failed to save decision: ' + err.message);
  }
}

// Event delegation: ONE listener on #results reads data-* attributes instead
// of each button carrying hand-built inline JS. This is what actually fixes
// the bug — no nested quotes to get wrong, ever, no matter how many future
// buttons get added here.
document.getElementById('results').addEventListener('click', function (e) {
  var btn = e.target.closest('[data-topic-id]');
  if (!btn) return;
  var topicId = btn.getAttribute('data-topic-id');
  var decision = btn.getAttribute('data-decision');
  if (topicId && decision) {
    decideReview(topicId, decision);
  }
});

async function runAction(url, btn) {
  var resultsDiv = document.getElementById('results');
  resultsDiv.innerHTML = '<p>Running…</p>';
  btn.disabled = true;
  try {
    var res = await fetch(url, { credentials: 'same-origin' });
    var data = await res.json();
    resultsDiv.innerHTML = renderResult(data);
  } catch (err) {
    resultsDiv.innerHTML = '<p class="err">Request failed: ' + escapeHtml(err.message) + '</p>';
  } finally {
    btn.disabled = false;
  }
}
</script>
</body>
</html>`;
}
