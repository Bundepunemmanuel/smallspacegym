// Free stock photo search + download across:
//   - Keyed APIs (tried first when configured): Pexels, Unsplash, Pixabay
//   - No-API-key fallbacks (used when keys aren't set or return <3 candidates):
//     Openverse (commercial CC photos) and Wikimedia Commons (CC/public domain)
// Used by stock-only boards (e.g. pilates-workout-corners) so ZERO AI images
// are generated and ZERO Cloudflare Workers AI Neurons are consumed.

import { PIN_WIDTH, PIN_HEIGHT } from '../config.js';
import { PhotonImage, resize, crop, SamplingFilter } from '@cf-wasm/photon/workerd';

const MAX_STOCK_IMAGE_BYTES = 6 * 1024 * 1024;
const JPEG_QUALITY = 84;
const MIN_KEYED_RESULTS_BEFORE_NOKEY = 3;
const BOT_USER_AGENT = 'smallspacegym-automation-worker/1.0 (https://smallspacegym.vercel.app)';

export function getConfiguredStockProviders(env) {
  const providers = [];
  if (env.PEXELS_API_KEY) providers.push('pexels');
  if (env.UNSPLASH_ACCESS_KEY) providers.push('unsplash');
  if (env.PIXABAY_API_KEY) providers.push('pixabay');
  // Always available without API keys
  providers.push('openverse', 'wikimedia');
  return providers;
}

export async function searchStockPhotos(env, query, { perPage = 10, excludedUrls = new Set() } = {}) {
  const keyedProviders = [];
  if (env.PEXELS_API_KEY) keyedProviders.push('pexels');
  if (env.UNSPLASH_ACCESS_KEY) keyedProviders.push('unsplash');
  if (env.PIXABAY_API_KEY) keyedProviders.push('pixabay');

  const all = [];
  const providersUsed = [];
  const errors = [];

  const collect = (batch) => {
    for (const item of batch) {
      if (!item.downloadUrl || !item.downloadUrl.startsWith('https://')) continue;
      if (excludedUrls.has(item.downloadUrl) || (item.pageUrl && excludedUrls.has(item.pageUrl))) continue;
      all.push(item);
    }
  };

  // 1. Try keyed providers first (higher quality & rate limits)
  for (const provider of keyedProviders) {
    providersUsed.push(provider);
    try {
      let batch = [];
      if (provider === 'pexels') batch = await searchPexels(env.PEXELS_API_KEY, query, perPage);
      else if (provider === 'unsplash') batch = await searchUnsplash(env.UNSPLASH_ACCESS_KEY, query, perPage);
      else if (provider === 'pixabay') batch = await searchPixabay(env.PIXABAY_API_KEY, query, perPage);
      collect(batch);
    } catch (err) {
      errors.push(`${provider}: ${err.message}`);
    }
  }

  // 2. Fall back to no-API-key providers when keyed providers are absent or sparse
  if (all.length < MIN_KEYED_RESULTS_BEFORE_NOKEY) {
    const shortQuery = shortenQueryForNoKey(query);

    providersUsed.push('openverse');
    try {
      collect(await searchOpenverse(shortQuery, perPage));
    } catch (err) {
      errors.push(`openverse: ${err.message}`);
    }

    providersUsed.push('wikimedia');
    try {
      collect(await searchWikimediaCommons(shortQuery, perPage));
    } catch (err) {
      errors.push(`wikimedia: ${err.message}`);
    }
  }

  // Deduplicate within this search batch
  const seen = new Set();
  const deduped = all.filter((item) => {
    const key = item.pageUrl || item.downloadUrl;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Prefer keyed modern stock first, then vertical/portrait photos closest to 2:3
  const providerRank = { pexels: 0, unsplash: 0, pixabay: 0, openverse: 1, wikimedia: 2 };
  deduped.sort((a, b) => {
    const rankDiff = (providerRank[a.provider] ?? 3) - (providerRank[b.provider] ?? 3);
    if (rankDiff !== 0) return rankDiff;
    const ratioScore = (item) => {
      if (!item.width || !item.height) return 1;
      return Math.abs(item.width / item.height - 2 / 3);
    };
    return ratioScore(a) - ratioScore(b);
  });

  return { candidates: deduped, providers: providersUsed, errors };
}

// Openverse & Wikimedia return 0 results on long 6-word prompts; keep the 3 most concrete words.
function shortenQueryForNoKey(query) {
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'from', 'your', 'one', 'small', 'compact', 'minimalist', 'apartment', 'corner', 'setup', 'stored']);
  const words = String(query || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w));
  return (words.length >= 2 ? words.slice(0, 3) : String(query || '').split(/\s+/).slice(0, 3)).join(' ');
}

async function searchPexels(apiKey, query, perPage) {
  const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&orientation=portrait&per_page=${perPage}`;
  const res = await fetch(url, {
    headers: { Authorization: apiKey },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const photos = Array.isArray(data.photos) ? data.photos : [];
  return photos.map((p) => ({
    provider: 'pexels',
    id: String(p.id),
    pageUrl: p.url || '',
    downloadUrl: p.src?.large2x || p.src?.large || p.src?.portrait || '',
    credit: p.photographer ? `${p.photographer} via Pexels` : 'Pexels',
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
  }));
}

async function searchUnsplash(accessKey, query, perPage) {
  const url = `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&orientation=portrait&per_page=${perPage}&content_filter=high`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Client-ID ${accessKey}`,
      'Accept-Version': 'v1',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const results = Array.isArray(data.results) ? data.results : [];
  return results.map((p) => ({
    provider: 'unsplash',
    id: String(p.id),
    pageUrl: p.links?.html || '',
    downloadUrl: p.urls?.regular || p.urls?.small || '',
    credit: p.user?.name ? `${p.user.name} via Unsplash` : 'Unsplash',
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
  }));
}

async function searchPixabay(apiKey, query, perPage) {
  const url = `https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(query)}&image_type=photo&orientation=vertical&per_page=${perPage}&safesearch=true`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const hits = Array.isArray(data.hits) ? data.hits : [];
  return hits.map((p) => ({
    provider: 'pixabay',
    id: String(p.id),
    pageUrl: p.pageURL || '',
    downloadUrl: p.largeImageURL || p.webformatURL || '',
    credit: p.user ? `${p.user} via Pixabay` : 'Pixabay',
    width: Number(p.imageWidth) || 0,
    height: Number(p.imageHeight) || 0,
  }));
}

async function searchOpenverse(query, perPage) {
  const url =
    `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}` +
    `&page_size=${perPage}&license_type=commercial&aspect_ratio=tall&category=photograph`;
  const res = await fetch(url, {
    headers: { 'User-Agent': BOT_USER_AGENT },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const results = Array.isArray(data.results) ? data.results : [];
  return results.map((p) => {
    const lic = p.license ? `CC ${String(p.license).toUpperCase()}${p.license_version ? ' ' + p.license_version : ''}` : 'CC';
    return {
      provider: 'openverse',
      id: String(p.id),
      pageUrl: p.foreign_landing_url || '',
      downloadUrl: p.url || '',
      credit: p.creator ? `${p.creator} (${lic}) via Openverse` : `${lic} via Openverse`,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
    };
  });
}

async function searchWikimediaCommons(query, perPage) {
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6` +
    `&gsrlimit=${perPage}&gsrsearch=${encodeURIComponent(query + ' filetype:bitmap')}` +
    `&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=1200&format=json`;
  const res = await fetch(url, {
    headers: { 'User-Agent': BOT_USER_AGENT },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.code || 'api_error');

  const pages = Object.values(data.query?.pages || {});
  const out = [];
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info) continue;
    const mime = (info.mime || '').toLowerCase();
    if (!mime.startsWith('image/jpeg') && !mime.startsWith('image/png') && !mime.startsWith('image/webp')) continue;
    const width = Number(info.width) || 0;
    const height = Number(info.height) || 0;
    // Skip tiny icons or wide landscape banners that crop poorly to 2:3
    if (width < 600 || height < 700 || height < width * 0.9) continue;

    const rawArtist = info.extmetadata?.Artist?.value || '';
    const artist = rawArtist.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const license = info.extmetadata?.LicenseShortName?.value || 'CC';
    out.push({
      provider: 'wikimedia',
      id: String(page.pageid),
      pageUrl: info.descriptionurl || '',
      downloadUrl: info.thumburl || info.url || '',
      credit: artist ? `${artist.slice(0, 60)} (${license}) via Wikimedia Commons` : `${license} via Wikimedia Commons`,
      width: Number(info.thumbwidth) || width,
      height: Number(info.thumbheight) || height,
    });
  }
  return out;
}

export async function downloadAndFormatStockPin(candidate) {
  const res = await fetch(candidate.downloadUrl, {
    headers: { 'User-Agent': BOT_USER_AGENT },
  });
  if (!res.ok) {
    throw new Error(`Failed downloading stock image (${res.status}) from ${candidate.provider}`);
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('image/jpeg') && !contentType.startsWith('image/png') && !contentType.startsWith('image/webp')) {
    throw new Error(`Unsupported stock image content-type: ${contentType}`);
  }

  const buf = await res.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > MAX_STOCK_IMAGE_BYTES) {
    throw new Error(`Stock image size out of bounds (${buf.byteLength} bytes)`);
  }

  const inputBytes = new Uint8Array(buf);
  const inputImage = PhotonImage.new_from_byteslice(inputBytes);
  const srcWidth = inputImage.get_width();
  const srcHeight = inputImage.get_height();

  // Center-crop to exact 2:3 vertical Pinterest ratio, then resize to 1000x1500
  let cropWidth = Math.round(srcHeight * (2 / 3));
  let cropHeight = srcHeight;
  if (cropWidth > srcWidth) {
    cropWidth = srcWidth;
    cropHeight = Math.round(srcWidth * (3 / 2));
  }
  const x1 = Math.max(0, Math.floor((srcWidth - cropWidth) / 2));
  const y1 = Math.max(0, Math.floor((srcHeight - cropHeight) / 2));
  const x2 = x1 + cropWidth;
  const y2 = y1 + cropHeight;

  const croppedImage = crop(inputImage, x1, y1, x2, y2);
  const resizedImage = resize(croppedImage, PIN_WIDTH, PIN_HEIGHT, SamplingFilter.Lanczos3);
  const outputBytes = resizedImage.get_bytes_jpeg(JPEG_QUALITY);

  inputImage.free();
  croppedImage.free();
  resizedImage.free();

  return outputBytes;
}
