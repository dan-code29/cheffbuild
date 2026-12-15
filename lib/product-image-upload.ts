'use client';

const maxImageSize = 5 * 1024 * 1024;
const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

async function getChecksum(file: File): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readError(response: Response, fallback: string): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = body.error;
    if (typeof error === 'string') {
      const code = 'code' in body && typeof body.code === 'string' ? body.code : null;
      return code ? `${error} (code: ${code})` : error;
    }
  }
  return fallback;
}

export async function uploadProductImage(file: File, ownerId: string): Promise<string> {
  if (!allowedTypes.has(file.type)) {
    throw new Error('Format non supporté. Utilisez JPG, PNG ou WEBP.');
  }
  if (file.size <= 0 || file.size > maxImageSize) {
    throw new Error('Chaque image doit peser au maximum 5 Mo.');
  }

  const checksumSha256 = await getChecksum(file);
  const presignResponse = await fetch('/api/admin/products/images/presign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ownerId,
      filename: file.name,
      contentType: file.type,
      size: file.size,
      checksumSha256,
    }),
  });
  if (!presignResponse.ok) {
    throw new Error(await readError(presignResponse, 'Impossible de préparer le téléversement.'));
  }

  const presigned: {
    key: string;
    url: string;
    headers: Record<string, string>;
    size: number;
    checksumSha256: string;
  } = await presignResponse.json();

  const uploadResponse = await fetch(presigned.url, {
    method: 'PUT',
    headers: presigned.headers,
    body: file,
  });
  if (!uploadResponse.ok) {
    throw new Error('Le téléversement vers le stockage R2 a échoué.');
  }

  const completeResponse = await fetch('/api/admin/products/images/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ownerId,
      key: presigned.key,
      contentType: file.type,
      size: file.size,
      checksumSha256: presigned.checksumSha256,
    }),
  });
  if (!completeResponse.ok) {
    throw new Error(await readError(completeResponse, 'Impossible de vérifier l’image téléversée.'));
  }

  const completed: { key: string } = await completeResponse.json();
  return completed.key;
}
