// RSS feed generation — one feed per board.
// Points <media:content> to the dedicated Pinterest pin graphic
// (images/pins/{category}-{slug}.jpg), while article pages show the clean
// uncaptioned hero photo (images/{category}-{slug}.jpg).

import { SITE_NAME, getSiteBaseUrl, PIN_WIDTH, PIN_HEIGHT, derivePinImageFileName } from '../config.js';

export async function renderFeedXml(env, boardSlug) {
  const baseUrl = getSiteBaseUrl(env);
  const category = await env.DB
    .prepare(`SELECT slug, name, board_slug FROM categories WHERE board_slug = ?`)
    .bind(boardSlug)
    .first();

  if (!category) {
    return null;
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
      const pinImageUrl = `${baseUrl}/images/pins/${derivePinImageFileName(item.file_path)}`;
      const pubDate = new Date(item.published_at.replace(' ', 'T') + 'Z').toUTCString();
      return `  <item>
    <title>${escapeXml(item.title)}</title>
    <link>${escapeXml(item.url)}</link>
    <description>${escapeXml(item.pin_description || item.meta_description || '')}</description>
    <media:content url="${escapeXml(pinImageUrl)}" type="image/jpeg" medium="image" width="${PIN_WIDTH}" height="${PIN_HEIGHT}" />
    <guid isPermaLink="true">${escapeXml(item.url)}</guid>
    <pubDate>${pubDate}</pubDate>
  </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
<channel>
  <title>${escapeXml(SITE_NAME)} — ${escapeXml(category.name)}</title>
  <link>${escapeXml(baseUrl)}</link>
  <description>Practical dog and cat fixes for small apartments — ${escapeXml(category.name)}.</description>
${itemsXml}
</channel>
</rss>`;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
