// Image storage abstraction: prefers Cloudflare R2 (env.IMAGES_BUCKET) so D1
// stays lean, and falls back seamlessly to D1 base64 columns when R2 is not
// configured.

export async function saveImage(env, topicId, kind, base64Data) {
  // kind: 'hero' | 'pin'
  const key = `${kind}/${topicId}.jpg`;
  const bytes = base64ToUint8Array(base64Data);

  if (env.IMAGES_BUCKET) {
    await env.IMAGES_BUCKET.put(key, bytes, {
      httpMetadata: { contentType: 'image/jpeg' },
    });
    const col = kind === 'pin' ? 'pin_image_key' : 'image_key';
    const b64Col = kind === 'pin' ? 'pin_image_base64' : 'image_base64';
    await env.DB
      .prepare(`UPDATE page_content SET ${col} = ?, ${b64Col} = NULL, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(key, topicId)
      .run();
    return { storage: 'r2', key };
  }

  const b64Col = kind === 'pin' ? 'pin_image_base64' : 'image_base64';
  await env.DB
    .prepare(`UPDATE page_content SET ${b64Col} = ?, updated_at = datetime('now') WHERE topic_id = ?`)
    .bind(base64Data, topicId)
    .run();
  return { storage: 'd1', key: null };
}

export async function loadImageBase64(env, topicId, kind = 'hero') {
  const col = kind === 'pin' ? 'pin_image_key' : 'image_key';
  const b64Col = kind === 'pin' ? 'pin_image_base64' : 'image_base64';

  const row = await env.DB
    .prepare(`SELECT ${col} AS img_key, ${b64Col} AS img_b64 FROM page_content WHERE topic_id = ?`)
    .bind(topicId)
    .first();

  if (!row) return null;

  if (row.img_key && env.IMAGES_BUCKET) {
    const obj = await env.IMAGES_BUCKET.get(row.img_key);
    if (obj) {
      const buf = await obj.arrayBuffer();
      return uint8ArrayToBase64(new Uint8Array(buf));
    }
  }

  return row.img_b64 || null;
}

export function base64ToUint8Array(base64) {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
