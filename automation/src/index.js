// Entry point — wires routes to agents, plus signed-cookie ops dashboard,
// separate hero/pin image previews, and daily Neuron budget telemetry.

import { runTopicScout } from './agents/topicScout.js';
import { runViabilityChecker } from './agents/viabilityChecker.js';
import { runWriter } from './agents/writer.js';
import { runImageGenerator } from './agents/imageGenerator.js';
import { runImageQA } from './agents/imageQA.js';
import { runCategoryAudit } from './agents/categoryAudit.js';
import { runAssembler } from './agents/assembler.js';
import { renderFeedXml } from './lib/feed.js';
import { checkOpsPassword, createSessionCookieHeader, verifyLoginPassword } from './lib/auth.js';
import { loadImageBase64, base64ToUint8Array } from './lib/storage.js';
import { getUsageBreakdown } from './lib/usage.js';
import { STATUS } from './config.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // PUBLIC — Pinterest's crawler fetches these directly.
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
        const usage = await getUsageBreakdown(env);

        return Response.json({
          ok: true,
          db_connected: true,
          r2_bound: Boolean(env.IMAGES_BUCKET),
          categories: categories.results,
          seeded_topics: topicCount.n,
          neuron_usage: usage,
          secrets_present: {
            GITHUB_PAT: Boolean(env.GITHUB_PAT),
            EXA_API_KEY: Boolean(env.EXA_API_KEY),
            TAVILY_API_KEY: Boolean(env.TAVILY_API_KEY),
            GROQ_API_KEY: Boolean(env.GROQ_API_KEY),
            GEMINI_API_KEY: Boolean(env.GEMINI_API_KEY),
            SESSION_SECRET: Boolean(env.SESSION_SECRET),
            PEXELS_API_KEY: Boolean(env.PEXELS_API_KEY),
            UNSPLASH_ACCESS_KEY: Boolean(env.UNSPLASH_ACCESS_KEY),
            PIXABAY_API_KEY: Boolean(env.PIXABAY_API_KEY),
          },
        });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // --- Dashboard auth (signed HMAC cookie, never raw password) ---
    if (url.pathname === '/dashboard') {
      if (!(await checkOpsPassword(request, env))) {
        return htmlResponse(renderLoginPage(false));
      }
      return htmlResponse(renderDashboardPage());
    }

    if (url.pathname === '/dashboard/login' && request.method === 'POST') {
      const form = await request.formData();
      const password = form.get('password');
      if (verifyLoginPassword(password, env)) {
        const cookieHeader = await createSessionCookieHeader(env);
        const headers = new Headers({ Location: '/dashboard' });
        headers.append('Set-Cookie', cookieHeader);
        return new Response(null, { status: 302, headers });
      }
      return htmlResponse(renderLoginPage(true), 401);
    }

    // --- Agent triggers ---
    const agentRoutes = {
      '/run/topic-scout': runTopicScout,
      '/run/viability-checker': runViabilityChecker,
      '/run/writer': runWriter,
      '/run/image-generator': runImageGenerator,
      '/run/image-qa': runImageQA,
      '/run/assembler': runAssembler,
      '/run/category-audit': runCategoryAudit,
    };

    if (agentRoutes[url.pathname]) {
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      try {
        const opts = url.pathname === '/run/image-generator' && url.searchParams.get('model') === 'dev'
          ? { useDevFallback: true }
          : undefined;
        const summary = await agentRoutes[url.pathname](env, opts);
        return Response.json({ ok: true, summary });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // --- Review Queue (LEFT JOIN page_content so manual-check/stuck topics show too) ---
    if (url.pathname === '/review-queue' && request.method === 'GET') {
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT t.id, t.title, t.keyword, t.category_slug, t.status, t.rejection_reason,
                    t.error_count, t.last_error,
                    pc.meta_description, pc.body_html, pc.visual_spec, pc.image_model,
                    pc.image_attempts, pc.image_qa_notes, pc.qa_attempts, pc.pin_title
             FROM review_queue rq
             JOIN topics t ON t.id = rq.topic_id
             LEFT JOIN page_content pc ON pc.topic_id = t.id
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
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      try {
        const body = await request.json();
        const topicId = Number(body.topic_id);
        const decision = body.decision;
        const allowed = ['approved', 'rejected', 'retry_image', 'retry_viability'];
        if (!topicId || !allowed.includes(decision)) {
          return Response.json({ ok: false, error: 'topic_id and valid decision required' }, { status: 400 });
        }

        if (decision === 'retry_image') {
          await env.DB
            .prepare(`UPDATE topics SET status = ?, error_count = 0, last_error = NULL, updated_at = datetime('now') WHERE id = ?`)
            .bind(STATUS.WRITTEN, topicId)
            .run();
          await env.DB
            .prepare(`UPDATE page_content SET qa_attempts = 0, updated_at = datetime('now') WHERE topic_id = ?`)
            .bind(topicId)
            .run();
        } else if (decision === 'retry_viability') {
          await env.DB
            .prepare(`UPDATE topics SET status = ?, error_count = 0, last_error = NULL, updated_at = datetime('now') WHERE id = ?`)
            .bind(STATUS.PROPOSED, topicId)
            .run();
        } else {
          const newStatus = decision === 'approved' ? STATUS.APPROVED : STATUS.REJECTED_BY_HUMAN;
          await env.DB
            .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
            .bind(newStatus, topicId)
            .run();
        }

        await env.DB
          .prepare(`UPDATE review_queue SET decision = ?, decided_at = datetime('now') WHERE topic_id = ?`)
          .bind(decision, topicId)
          .run();
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // Serve clean hero image (/image/:id) or final captioned pin (/pin-image/:id)
    if (url.pathname.startsWith('/image/') || url.pathname.startsWith('/pin-image/')) {
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      const isPin = url.pathname.startsWith('/pin-image/');
      const topicId = Number(url.pathname.split(isPin ? '/pin-image/' : '/image/')[1]);
      if (!topicId) return new Response('Invalid topic ID', { status: 400 });

      try {
        const b64 = await loadImageBase64(env, topicId, isPin ? 'pin' : 'hero');
        if (!b64) {
          return new Response(isPin ? 'No pin image stored yet' : 'No hero image stored for this topic', { status: 404 });
        }
        return new Response(base64ToUint8Array(b64), { headers: { 'Content-Type': 'image/jpeg' } });
      } catch (err) {
        return new Response('Error loading image: ' + err.message, { status: 500 });
      }
    }

    if (url.pathname === '/debug/usage') {
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      return Response.json({ ok: true, usage: await getUsageBreakdown(env) });
    }

    if (url.pathname === '/debug/topics') {
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT id, category_slug, keyword, status, rejection_reason, error_count, last_error, source, created_at
             FROM topics ORDER BY id DESC LIMIT 40`
          )
          .all();
        return Response.json({ ok: true, topics: results });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/debug/page-content') {
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
      try {
        const { results } = await env.DB
          .prepare(
            `SELECT t.id, t.category_slug, t.title, t.status, pc.visual_spec, pc.image_model, pc.meta_description, pc.body_html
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
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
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
      if (!(await checkOpsPassword(request, env))) return new Response('Unauthorized', { status: 401 });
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

  async scheduled(event, env) {
    const cron = event.cron;
    const stepsBySchedule = {
      '0 9 * * *': ['topic_scout', () => runTopicScout(env)],
      '0 10,14,18,22 * * *': [
        'viability_and_writer_wave',
        async () => {
          const viabilityResult = await runViabilityChecker(env, { maxAiPerRun: 2, maxStockPerRun: 1 });
          const writerResult = await runWriter(env, { maxAiPerRun: 2, maxStockPerRun: 1 });
          return { viability_checker: viabilityResult, writer: writerResult };
        },
      ],
      '15 10,14,18,22 * * *': ['image_generator_wave', () => runImageGenerator(env, { maxAiPerRun: 2, maxStockPerRun: 1 })],
      '30 10,14,18,22 * * *': [
        'image_qa_and_assembler_wave',
        async () => {
          const qaResult = await runImageQA(env, { batchSize: 3 });
          const assemblerResult = await runAssembler(env, { batchSize: 3 });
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
  body { font-family: -apple-system, sans-serif; max-width: 720px; margin: 24px auto; padding: 0 16px; }
  h2 { margin-bottom: 4px; }
  .section { margin: 20px 0; }
  button.action { display: block; width: 100%; padding: 14px; margin: 8px 0; background: #222; color: #fff; border: none; border-radius: 6px; text-align: center; font-size: 15px; cursor: pointer; }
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
    <button class="action" onclick="runAction('/run/image-generator', this)">Run Image Generator (FLUX.2 / Stock)</button>
    <button class="action" onclick="runAction('/run/image-qa', this)">Run Image QA (blind)</button>
    <button class="action" onclick="runAction('/run/assembler', this)">Run Assembler (publishes live)</button>
  </div>
  <div class="section">
    <strong>Review</strong>
    <button class="action" onclick="loadReviewQueue()">Review Queue</button>
  </div>
  <div class="section">
    <strong>Inspect data</strong>
    <button class="action secondary" onclick="runAction('/debug/usage', this)">Daily Neuron budget</button>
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
window.onerror = function (message, source, lineno) {
  var el = document.createElement('div');
  el.style.cssText = 'background:#fee;color:#900;padding:10px;border:2px solid #900;margin-bottom:10px;font-size:13px;white-space:pre-wrap';
  el.textContent = 'JS ERROR: ' + message + ' (line ' + lineno + ')';
  document.body.insertBefore(el, document.body.firstChild);
};

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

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

async function fetchJsonSafe(url, options) {
  var res = await fetch(url, Object.assign({ credentials: 'same-origin' }, options || {}));
  if (res.status === 401) {
    throw new Error('Unauthorized (session expired or cookie changed) — refresh this page and log in again.');
  }
  var text = await res.text();
  var data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 200));
  }
  return data;
}

async function loadReviewQueue() {
  var resultsDiv = document.getElementById('results');
  resultsDiv.innerHTML = '<p>Loading review queue…</p>';
  try {
    var data = await fetchJsonSafe('/review-queue');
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
      badge = '<span style="color:#e67e22;font-weight:bold">QA DISPUTED — Groq and Gemini disagree</span>';
    } else if (item.status === 'caption_mismatch') {
      badge = '<span style="color:#e67e22;font-weight:bold">CAPTION FLAGGED — check verification note</span>';
    } else if (item.status === 'needs_manual_check') {
      badge = '<span style="color:#06c;font-weight:bold">MANUAL CHECK — viability uncertain</span>';
    } else if (item.status === 'error_stuck') {
      badge = '<span style="color:#900;font-weight:bold">STUCK AFTER REPEATED ERRORS</span>';
    } else {
      badge = '<span style="color:#080;font-weight:bold">Blind QA passed</span>';
    }
    html += '<div style="border:1px solid #ddd;border-radius:8px;padding:12px;margin-bottom:16px">';
    html += '<img class="review-img" src="/image/' + item.id + '" style="width:100%;max-width:300px;border-radius:6px;display:block;margin-bottom:8px">';
    if (item.pin_title) {
      html += '<p style="font-size:12px;margin:0 0 6px"><a href="/pin-image/' + item.id + '" target="_blank" rel="noopener">Preview pin graphic</a></p>';
    }
    html += '<div style="margin-bottom:4px">' + badge + '</div>';
    html += '<h4 style="margin:4px 0">' + escapeHtml(item.title || item.keyword) + '</h4>';
    html += '<p style="font-size:13px;color:#555;margin:4px 0">' + escapeHtml(item.category_slug) + (item.image_model ? ' · ' + escapeHtml(item.image_model) : '') + '</p>';
    if (item.visual_spec) {
      html += '<p style="font-size:12px;color:#444;background:#f7f7f7;padding:6px 8px;border-radius:4px"><strong>Visual spec:</strong> ' + escapeHtml(item.visual_spec) + '</p>';
    }
    if (bodyText.trim()) {
      html += '<p style="font-size:14px;margin:8px 0">' + escapeHtml(bodyText.slice(0, 300)) + (bodyText.length > 300 ? '…' : '') + '</p>';
    }
    if (item.rejection_reason) {
      html += '<p style="font-size:12px;color:#666">Reason: ' + escapeHtml(item.rejection_reason) + '</p>';
    }
    if (item.last_error) {
      html += '<p style="font-size:12px;color:#900">Last error: ' + escapeHtml(item.last_error) + '</p>';
    }
    if (item.image_qa_notes) {
      html += '<p style="font-size:12px;color:#777;white-space:pre-line">QA notes: ' + escapeHtml(item.image_qa_notes) + '</p>';
    }
    html += '<div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px">';
    if (item.status === 'needs_manual_check') {
      html += '<button class="action secondary" style="width:auto;padding:10px 18px;margin:0" data-topic-id="' + item.id + '" data-decision="retry_viability">Retry Viability</button>';
    } else {
      html += '<button class="action" style="width:auto;padding:10px 18px;margin:0" data-topic-id="' + item.id + '" data-decision="approved">Approve</button>';
      html += '<button class="action secondary" style="width:auto;padding:10px 18px;margin:0" data-topic-id="' + item.id + '" data-decision="retry_image">Retry Image</button>';
    }
    html += '<button class="action secondary" style="width:auto;padding:10px 18px;margin:0" data-topic-id="' + item.id + '" data-decision="rejected">Reject</button>';
    html += '</div></div>';
  });
  resultsDiv.innerHTML = html;
  resultsDiv.querySelectorAll('img.review-img').forEach(function (img) {
    img.addEventListener('error', function () {
      img.style.display = 'none';
    });
  });
}

async function decideReview(topicId, decision) {
  try {
    var data = await fetchJsonSafe('/review-queue/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic_id: Number(topicId), decision: decision }),
    });
    if (data.error) throw new Error(data.error);
    loadReviewQueue();
  } catch (err) {
    var resultsDiv = document.getElementById('results');
    resultsDiv.innerHTML = '<p class="err">Failed to save decision: ' + escapeHtml(err.message) + '</p>' + resultsDiv.innerHTML;
  }
}

document.getElementById('results').addEventListener('click', function (e) {
  var btn = e.target.closest('[data-topic-id]');
  if (!btn) return;
  var topicId = btn.getAttribute('data-topic-id');
  var decision = btn.getAttribute('data-decision');
  if (topicId && decision) decideReview(topicId, decision);
});

async function runAction(url, btn) {
  var resultsDiv = document.getElementById('results');
  resultsDiv.innerHTML = '<p>Running…</p>';
  btn.disabled = true;
  try {
    var data = await fetchJsonSafe(url);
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
