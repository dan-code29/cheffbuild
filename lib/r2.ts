import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';

export const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

export class R2ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'R2ConfigurationError';
  }
}

const imageTypes = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

let client: S3Client | undefined;

function getR2Config() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  const publicBaseUrl = process.env.R2_PUBLIC_BASE_URL;
  const missing = [
    !accountId && 'R2_ACCOUNT_ID',
    !accessKeyId && 'R2_ACCESS_KEY_ID',
    !secretAccessKey && 'R2_SECRET_ACCESS_KEY',
    !bucket && 'R2_BUCKET',
    !publicBaseUrl && 'R2_PUBLIC_BASE_URL',
  ].filter((name): name is string => Boolean(name));

  if (
    missing.length > 0 ||
    !accountId ||
    !accessKeyId ||
    !secretAccessKey ||
    !bucket ||
    !publicBaseUrl
  ) {
    throw new R2ConfigurationError(`Variables R2 manquantes : ${missing.join(', ')}.`);
  }
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new R2ConfigurationError('R2_ACCOUNT_ID invalide.');
  }
  getPublicBaseUrl();

  return { accountId, accessKeyId, secretAccessKey, bucket };
}

function getR2Client() {
  if (!client) {
    const { accountId, accessKeyId, secretAccessKey } = getR2Config();
    client = new S3Client({
      region: 'auto',
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  return client;
}

export function isAllowedImageType(contentType: string): boolean {
  return imageTypes.has(contentType);
}

export function sanitizeImageFilename(filename: string, contentType: string): string {
  const extension = imageTypes.get(contentType);
  if (!extension) {
    throw new Error('Type de fichier image non autorisé.');
  }

  const baseName = filename.replace(/\\/g, '/').split('/').pop() || 'image';
  const stem = baseName.replace(/\.[^.]*$/, '');
  const safeStem = stem
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

  return `${safeStem || 'image'}.${extension}`;
}

export function validateImageUpload(contentType: string, size: number): void {
  if (!isAllowedImageType(contentType)) {
    throw new Error('Seuls les fichiers JPEG, PNG et WebP sont autorisés.');
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_IMAGE_SIZE) {
    throw new Error('Chaque image doit peser au maximum 5 Mo.');
  }
}

function validateOwnerId(ownerId: string): void {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(ownerId)) {
    throw new Error('Identifiant de produit invalide.');
  }
}

function isValidProductKey(key: string): boolean {
  const parts = key.split('/');
  return (
    parts.length === 3 &&
    parts[0] === 'products' &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(parts[1]) &&
    /^[a-f0-9]{64}-[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(parts[2])
  );
}

function getPublicBaseUrl(): string {
  const value = process.env.R2_PUBLIC_BASE_URL;
  if (!value) {
    throw new R2ConfigurationError('R2_PUBLIC_BASE_URL manquante.');
  }

  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new R2ConfigurationError(
      'R2_PUBLIC_BASE_URL doit être une URL HTTPS publique sans paramètres.'
    );
  }

  return url.toString().replace(/\/+$/, '');
}

function validateChecksumSha256(checksumSha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(checksumSha256)) {
    throw new Error('Empreinte de fichier invalide.');
  }
  return checksumSha256;
}

export async function createProductImageUpload(input: {
  ownerId: string;
  filename: string;
  contentType: string;
  size: number;
  checksumSha256: string;
}) {
  validateOwnerId(input.ownerId);
  validateImageUpload(input.contentType, input.size);
  const checksumHex = validateChecksumSha256(input.checksumSha256);
  const filename = sanitizeImageFilename(input.filename, input.contentType);
  const key = `products/${input.ownerId}/${checksumHex}-${filename}`;
  const { bucket } = getR2Config();
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ContentType: input.contentType,
    ContentLength: input.size,
  });
  const url = await getSignedUrl(getR2Client(), command, {
    expiresIn: 300,
    signableHeaders: new Set(['content-type']),
  });

  return {
    key,
    url,
    headers: {
      'Content-Type': input.contentType,
    },
    size: input.size,
    checksumSha256: input.checksumSha256,
  };
}

export async function uploadImage(input: {
  key: string;
  body: Uint8Array;
  contentType: string;
}): Promise<void> {
  if (!isValidProductKey(input.key)) {
    throw new Error('Clé d’image invalide.');
  }
  validateImageUpload(input.contentType, input.body.byteLength);
  const { bucket } = getR2Config();
  const sha256 = createHash('sha256').update(input.body).digest('hex');

  await getR2Client().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: input.key,
      Body: input.body,
      ContentLength: input.body.byteLength,
      ContentType: input.contentType,
      Metadata: { sha256 },
    })
  );
}

export async function deleteImage(key: string): Promise<void> {
  if (!isValidProductKey(key)) {
    throw new Error('Clé d’image invalide.');
  }
  const { bucket } = getR2Config();
  await getR2Client().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export async function verifyProductImageUpload(input: {
  key: string;
  ownerId: string;
  contentType: string;
  size: number;
  checksumSha256: string;
}): Promise<boolean> {
  validateOwnerId(input.ownerId);
  validateImageUpload(input.contentType, input.size);
  const checksumHex = validateChecksumSha256(input.checksumSha256);

  if (!isValidProductKey(input.key) || !input.key.startsWith(`products/${input.ownerId}/${checksumHex}-`)) {
    throw new Error('Clé d’image invalide.');
  }

  const { bucket } = getR2Config();
  const s3 = getR2Client();
  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: input.key }));
  if (head.ContentLength !== input.size || head.ContentType !== input.contentType) {
    return false;
  }

  const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: input.key }));
  const bytes = await object.Body?.transformToByteArray();
  if (!bytes || bytes.byteLength !== input.size) {
    return false;
  }

  const buffer = Buffer.from(bytes);
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  const detectedType =
    buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
      ? 'image/jpeg'
      : buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? 'image/png'
        : buffer.length >= 12 &&
            buffer.toString('ascii', 0, 4) === 'RIFF' &&
            buffer.toString('ascii', 8, 12) === 'WEBP'
          ? 'image/webp'
          : null;

  return actualHash === checksumHex && detectedType === input.contentType;
}

export function getPublicUrl(key: string): string {
  if (!isValidProductKey(key)) {
    throw new Error('Clé d’image invalide.');
  }

  const base = getPublicBaseUrl();
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  return `${base}/${encodedKey}`;
}

export function getR2KeyFromPublicUrl(value: string): string | null {
  const configuredBase = process.env.R2_PUBLIC_BASE_URL;
  if (!configuredBase) {
    return null;
  }

  try {
    const base = new URL(getPublicBaseUrl());
    const candidate = new URL(value);
    const basePath = base.pathname.replace(/\/+$/, '');
    const prefix = `${basePath}/`;

    if (
      candidate.origin !== base.origin ||
      !candidate.pathname.startsWith(prefix) ||
      candidate.search ||
      candidate.hash
    ) {
      return null;
    }

    const key = candidate.pathname
      .slice(prefix.length)
      .split('/')
      .map(decodeURIComponent)
      .join('/');

    return isValidProductKey(key) ? key : null;
  } catch {
    return null;
  }
}
