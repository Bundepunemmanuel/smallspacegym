// Free stock photo search + download across:
//   - Keyed APIs (tried first when configured): Pexels, Unsplash, Pixabay
//   - No-API-key fallbacks (used when keys aren't set or return <3 viable candidates):
//     Openverse (commercial CC photos) and Wikimedia Commons (CC/public domain)
// Strictly enforces species matching (dog / cat / pet), minimum resolution,
// photography-only filtering, and off-topic exclusion so bad stock photos are
// rejected BEFORE download or Image QA.

import { PIN_WIDTH, PIN_HEIGHT } from '../config.js';
import { PhotonImage, resize, crop, SamplingFilter } from '@cf-wasm/photon/workerd';

const MAX_STOCK_IMAGE_BYTES = 6 * 1024 * 1024;
const MIN_STOCK_WIDTH = 500;
const MIN_STOCK_HEIGHT = 550;
const JPEG_QUALITY = 84;
const MIN_KEYED_RESULTS_BEFORE_NOKEY = 3;
const BOT_USER_AGENT = 'apartment-paws-automation-worker/1.0 (https://apartmentpaws.vercel.app)';

const DOG_TERMS_RE = /\b(dog|dogs|puppy|puppies|canine|hound|retriever|golden|labrador|corgi|terrier|bulldog|poodle|beagle|dachshund|spaniel|pug|husky|shepherd|chihuahua|maltese|shiba|mutt|doggie|doggy)\b/i;
const CAT_TERMS_RE = /\b(cat|cats|kitten|kittens|feline|tabby|calico|siamese|ragdoll|persian|kitty|maine coon|tuxedo cat|housecat)\b/i;
const PET_GENERAL_RE = /\b(pet|pets|paw|paws|collar|leash|bowl|sofa|couch|bed|blanket|rug|window|home|indoor|living room|sleeping|nap|cozy)\b/i;
const OFFTOPIC_EXCLUDE_RE = /\b(wildlife|safari|lion|tiger|leopard|cheetah|bear|wolf|fox|deer|moose|horse|pony|cow|cattle|sheep|goat|pig|chicken|rooster|duck|goose|bird|parrot|owl|eagle|fish|goldfish|aquarium|reptile|snake|lizard|turtle|frog|insect|spider|butterfly|bee|street art|graffiti|car|cars|traffic|highway|motorcycle|truck|wedding|bride|beer|wine|cocktail|burger|pizza|cake|cartoon|illustration|vector|drawing|clipart|painting|sketch|3d|cgi|render|logo|banner|meme|icon|template|stamp|poster|book cover|magazine|costume|funeral|cemetery|weapon|gun|blood|injury|surgery|veterinary clinic surgery)\b/i;

export function getConfiguredStockProviders(env) {
  const providers = [];
  if (env.PEXELS_API_KEY) providers.push('pexels');
  if (env.UNSPLASH_ACCESS_KEY) providers.push('unsplash');
  if (env.PIXABAY_API_KEY) providers.push('pixabay');
  providers.push('openverse', 'wikimedia');
  return providers;
}

function getMetaText(item) {
  return String(item.metaText || '').replace(/\s+/g, ' ').trim();
}

function matchesSpecies(meta, species) {
  if (!meta) return false;
  const hasDog = DOG_TERMS_RE.test(meta);
  const hasCat = CAT_TERMS_RE.test(meta);
  if (species === 'cat') return hasCat && !hasDog;
  if (species === 'dog') return hasDog && !hasCat;
  return hasDog || hasCat;
}

function isOfftopicCandidate(item) {
  const meta = getMetaText(item);
  if (!meta) return false;
  return OFFTOPIC_EXCLUDE_RE.test(meta);
}

function scoreCandidate(meta, species) {
  let score = 0;
  if (!meta) return score;
  if (matchesSpecies(meta, species)) score += 4;
  else if (DOG_TERMS_RE.test(meta) || CAT_TERMS_RE.test(meta)) score += 1;

  const homeMatches = meta.match(/\b(indoor|indoors|home|house|apartment|room|living room|sofa|couch|bed|blanket|rug|carpet|floor|window|windowsill|cushion|pillow|bowl|sleep|sleeping|nap|resting|cozy|warm|morning|sunlight|sun)\b/gi);
  if (homeMatches) {
    score += Math.min(5, new Set(homeMatches.map((m) => m.toLowerCase())).size);
  }
  return score;
}

function hasAcceptableDimensions(item) {
  if (!item.width || !item.height) return true;
  if (item.width < MIN_STOCK_WIDTH || item.height < MIN_STOCK_HEIGHT) return false;
  // Reject extreme panoramic banners that crop badly into 2:3 vertical pins
  return item.width / item.height <= 1.35;
}

export async function searchStockPhotos(
  env,
  query,
  { perPage = 20, excludedUrls = new Set(), species = 'pet' } = {}
) {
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
      if (!hasAcceptableDimensions(item)) continue;
      all.push(item);
    }
  };

  // 1. Keyed providers first (Pixabay uses category=animals + photo-only filter)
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

  // Filter strictly for species + indoor photo quality
  const filterPool = (items, strictSpecies) => {
    const seen = new Set();
    return items.filter((item) => {
      const key = item.pageUrl || item.downloadUrl;
      if (seen.has(key)) return false;
      seen.add(key);
      if (isOfftopicCandidate(item)) return false;
      const meta = getMetaText(item);
      if (!meta) return !strictSpecies;
      if (strictSpecies) return matchesSpecies(meta, species);
      return DOG_TERMS_RE.test(meta) || CAT_TERMS_RE.test(meta) || PET_GENERAL_RE.test(meta);
    });
  };

  let viable = filterPool(all, true);

  // 2. Fall back to no-API-key providers when keyed results are absent or sparse
  if (viable.length < MIN_KEYED_RESULTS_BEFORE_NOKEY) {
    const shortQuery = shortenQueryForNoKey(query, species);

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

    viable = filterPool(all, true);
    if (!viable.length) {
      viable = filterPool(all, false);
    }
  }

  const providerRank = { pexels: 0, unsplash: 0, pixabay: 0, openverse: 1, wikimedia: 2 };
  viable.sort((a, b) => {
    const scoreDiff = scoreCandidate(getMetaText(b), species) - scoreCandidate(getMetaText(a), species);
    if (scoreDiff !== 0) return scoreDiff;
    const rankDiff = (providerRank[a.provider] ?? 3) - (providerRank[b.provider] ?? 3);
    if (rankDiff !== 0) return rankDiff;
    const ratioScore = (item) => {
      if (!item.width || !item.height) return 1;
      return Math.abs(item.width / item.height - 2 / 3);
    };
    return ratioScore(a) - ratioScore(b);
  });

  return { candidates: viable, providers: providersUsed, errors };
}

function shortenQueryForNoKey(query, species) {
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'from', 'your', 'one', 'small', 'apartment', 'home', 'indoor', 'quiet', 'mess', 'free', 'odor', 'protection']);
  const words = String(query || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w));
  const picked = words.length >= 2 ? words.slice(0, 3) : [species === 'cat' ? 'cat' : 'dog', 'indoor'];
  if (!picked.some((w) => w === 'dog' || w === 'cat' || w === 'pet' || w === 'puppy' || w === 'kitten')) {
    picked.unshift(species === 'cat' ? 'cat' : 'dog');
  }
  return picked.slice(0, 3).join(' ');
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
    metaText: p.alt || '',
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
    metaText: [p.alt_description, p.description].filter(Boolean).join(' '),
  }));
}

async function searchPixabay(apiKey, query, perPage) {
  const url =
    `https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}` +
    `&q=${encodeURIComponent(query)}` +
    `&category=animals&image_type=photo&orientation=vertical&per_page=${perPage}&safesearch=true&min_width=${MIN_STOCK_WIDTH}&min_height=${MIN_STOCK_HEIGHT}`;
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
    metaText: p.tags || '',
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
    const tags = Array.isArray(p.tags) ? p.tags.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean) : [];
    return {
      provider: 'openverse',
      id: String(p.id),
      pageUrl: p.foreign_landing_url || '',
      downloadUrl: p.url || '',
      credit: p.creator ? `${p.creator} (${lic}) via Openverse` : `${lic} via Openverse`,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
      metaText: [p.title, ...tags].filter(Boolean).join(' '),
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
    if (width < 600 || height < 700 || height < width * 0.9) continue;

    const rawArtist = info.extmetadata?.Artist?.value || '';
    const artist = rawArtist.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const license = info.extmetadata?.LicenseShortName?.value || 'CC';
    const metaText = [page.title, info.extmetadata?.ObjectName?.value, info.extmetadata?.ImageDescription?.value]
      .filter(Boolean)
      .join(' ')
      .replace(/<[^>]+>/g, ' ');
    out.push({
      provider: 'wikimedia',
      id: String(page.pageid),
      pageUrl: info.descriptionurl || '',
      downloadUrl: info.thumburl || info.url || '',
      credit: artist ? `${artist.slice(0, 60)} (${license}) via Wikimedia Commons` : `${license} via Wikimedia Commons`,
      width: Number(info.thumbwidth) || width,
      height: Number(info.thumbheight) || height,
      metaText,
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
