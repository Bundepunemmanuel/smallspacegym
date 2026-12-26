// Shared GitHub Contents API helper. This is the only file in the whole
// pipeline that actually writes to your live site repo — everything before
// Assembler has stayed inside D1.

const GITHUB_API = 'https://api.github.com';

function buildGitHubHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_PAT}`,
    'User-Agent': 'apartment-paws-automation-worker',
    Accept: 'application/vnd.github+json',
  };
}

// Reads a UTF-8 file from the repo named in env.GITHUB_REPO, returning
// { text, sha } or null when the file does not exist (404).
export async function readFileFromGitHub(env, path) {
  const [owner, repo] = env.GITHUB_REPO.split('/');
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}?ref=main`;
  const res = await fetch(url, { headers: buildGitHubHeaders(env) });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GitHub read failed for ${path}: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return {
    text: base64ToUtf8(data.content || ''),
    sha: data.sha || null,
  };
}

// Commits a file to the repo named in env.GITHUB_REPO (e.g. "user/repo").
// contentBase64 must already be base64 (GitHub's API requires this) — for
// text files, use utf8ToBase64() below first. Pass knownSha to skip extra GET.
export async function commitFileToGitHub(env, path, contentBase64, commitMessage, knownSha = null) {
  const [owner, repo] = env.GITHUB_REPO.split('/');
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`;
  const headers = buildGitHubHeaders(env);

  let sha = knownSha;
  if (!sha) {
    const existing = await fetch(url, { headers });
    if (existing.status === 200) {
      const data = await existing.json();
      sha = data.sha;
    }
  }

  const res = await fetch(url, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: commitMessage,
      content: contentBase64,
      branch: 'main',
      ...(sha ? { sha } : {}),
    }),
  });

  if (!res.ok) {
    throw new Error(`GitHub commit failed for ${path}: ${res.status} ${await res.text()}`);
  }

  return res.json();
}

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}
