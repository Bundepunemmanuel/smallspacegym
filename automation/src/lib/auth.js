// HMAC-SHA256 signed session cookies for the ops dashboard.
// Never stores the raw REVIEW_DASHBOARD_PASSWORD in the browser cookie.

export const SESSION_COOKIE = 'sgym_ops_session';
const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 days

function getSigningSecret(env) {
  return env.SESSION_SECRET || env.REVIEW_DASHBOARD_PASSWORD || '';
}

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmacSign(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export async function createSessionCookieHeader(env) {
  const secret = getSigningSecret(env);
  const payloadObj = { exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC, v: 1 };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(secret, payloadB64);
  const token = `${payloadB64}.${sig}`;
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=Lax`;
}

export function getCookie(request, name) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const match = cookieHeader.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export async function checkOpsPassword(request, env) {
  if (!env.REVIEW_DASHBOARD_PASSWORD) return false;

  // Direct header or query auth (for scripts/curl)
  const headerVal = request.headers.get('x-ops-password');
  if (headerVal && timingSafeEqualStr(headerVal, env.REVIEW_DASHBOARD_PASSWORD)) {
    return true;
  }

  const url = new URL(request.url);
  const queryVal = url.searchParams.get('password');
  if (queryVal && timingSafeEqualStr(queryVal, env.REVIEW_DASHBOARD_PASSWORD)) {
    return true;
  }

  // Signed session cookie
  const cookieVal = getCookie(request, SESSION_COOKIE);
  if (!cookieVal || !cookieVal.includes('.')) return false;

  const [payloadB64, sig] = cookieVal.split('.');
  if (!payloadB64 || !sig) return false;

  const secret = getSigningSecret(env);
  const expectedSig = await hmacSign(secret, payloadB64);
  if (!timingSafeEqualStr(sig, expectedSig)) return false;

  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
    return typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

export function verifyLoginPassword(submitted, env) {
  if (!env.REVIEW_DASHBOARD_PASSWORD || typeof submitted !== 'string') return false;
  return timingSafeEqualStr(submitted, env.REVIEW_DASHBOARD_PASSWORD);
}
