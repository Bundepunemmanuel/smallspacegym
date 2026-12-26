// Shared GitHub Contents API helper. This is the only file in the whole
// pipeline that actually writes to your live site repo — everything before
// Assembler has stayed inside D1.

const GITHUB_API = 'https://api.github.com';

// Commits a file to the repo named in env.GITHUB_REPO (e.g. "user/repo").
// contentBase64 must already be base64 (GitHub's API requires this) — for
// text files, use utf8ToBase64() below first.
export async function commitFileToGitHub(env, path, contentBase64, commitMessage) {
  const [owner, repo] = env.GITHUB_REPO.split('/');
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_PAT}`,
    'User-Agent': 'apartment-paws-automation-worker',
    Accept: 'application/vnd.github+json',
  };

  // Need the file's current sha to UPDATE it; omit entirely to CREATE new.
  let sha;
  const existing = await fetch(url, { headers });
  if (existing.status === 200) {
    const data = await existing.json();
    sha = data.sha;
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
