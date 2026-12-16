// RSS feed generation — one feed per board, per the handoff doc ("One feed
// per board... Feed generation should read from D1's record of published
// pages, not by crawling the live site — avoids a race condition where
// Pinterest fetches a page before Vercel's deploy finishes").
//
// IMPORTANT: these routes must be PUBLIC, not behind the ops password —
// Pinterest's crawler can't log into our dashboard. index.js must route
// /feed/*.xml to this BEFORE the checkOpsPassword gate.
//
// Pinterest takes the image specifically from <media:content> (confirmed via
// Pinterest's own RSS spec docs — not a generic <image> tag), so that's what
// gets used here, with the real dimensions every image is generated at.

import { SITE_BASE_URL } from '../config.js';

export async function renderFeedXml(env, boardSlug) {
  const category = await env.DB
    .prepare(`SELECT slug, name, board_slug FROM categories WHERE board_slug = ?`)
    .bind(boardSlug)
    .first();

  if (!category) {
    return null; // caller returns 404
  }

  const { results: items } = await env.DB
    .prepare(
      `SELECT pp.url, pp.file_path, pp.published_at, t.title, pc.meta_description, pc.pin_description
       FROM published_pages pp
       JOIN topics t ON t.id = pp.topic_id
       JOIN page_content pc ON pc.topic_id = pp.topic_id
       WHERE pp.board_slug = ?
       ORDER BY pp.published_at DESC
       LIMIT 200`
    )
    .bind(boardSlug)
    .all();

  const itemsXml = items
    .map((item) => {
      const imageUrl = `${SITE_BASE_URL}/images/${deriveImageFileName(item.file_path)}`;
      const pubDate = new Date(item.published_at.replace(' ', 'T') + 'Z').toUTCString();
      return `  <item>
    <title>${escapeXml(item.title)}</title>
    <link>${escapeXml(item.url)}</link>
    <description>${escapeXml(item.pin_description || item.meta_description || '')}</description>
    <media:content url="${escapeXml(imageUrl)}" medium="image" width="1000" height="1500" />
    <guid isPermaLink="true">${escapeXml(item.url)}</guid>
    <pubDate>${pubDate}</pubDate>
  </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
<channel>
  <title>Small Space Gym — ${escapeXml(category.name)}</title>
  <link>${SITE_BASE_URL}</link>
  <description>Renter-safe, no-permanent-fixture small-space home gym ideas — ${escapeXml(category.name)}.</description>
${itemsXml}
</channel>
</rss>`;
}

// file_path is "{category_slug}/{slug}.html" — image was committed to
// "images/{category_slug}-{slug}.jpg" by Assembler. Recomputed the same way
// here rather than needing a separate stored column for it.
function deriveImageFileName(filePath) {
  const [categorySlug, htmlFileName] = filePath.split('/');
  const slug = htmlFileName.replace('.html', '');
  return `${categorySlug}-${slug}.jpg`;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
