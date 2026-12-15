import { createHash } from 'node:crypto';
import { createClient } from '@libsql/client';
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

dotenv.config({ path: '.env.local' });
dotenv.config();

const maxImageSize = 5 * 1024 * 1024;
const allowedTypes = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);
const root = process.cwd();
const outputPath = path.join(root, 'scripts', 'r2-product-mapping.json');
const applyDatabase = process.argv.includes('--apply-db');
let r2BaseUrl;

function parsePublicBaseUrl(value, label) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} doit être une URL HTTPS publique sans paramètres.`);
  }
  return url;
}

const legacyBaseUrl = process.env.LEGACY_PUBLIC_BASE_URL
  ? parsePublicBaseUrl(process.env.LEGACY_PUBLIC_BASE_URL, 'LEGACY_PUBLIC_BASE_URL')
  : null;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Variable ${name} manquante.`);
  }
  return value;
}

function sanitizeFilename(filename, contentType) {
  const extension = allowedTypes.get(contentType);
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

function detectImageType(bytes, declaredType) {
  let detected;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    detected = 'image/jpeg';
  } else if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    detected = 'image/png';
  } else if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    detected = 'image/webp';
  }

  if (!detected || detected !== declaredType || !allowedTypes.has(detected)) {
    throw new Error('Type MIME absent ou ne correspondant pas aux données.');
  }
  if (bytes.length === 0 || bytes.length > maxImageSize) {
    throw new Error('Image vide ou supérieure à 5 Mo.');
  }

  return detected;
}

function publicUrlFor(key) {
  return `${r2BaseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

function isNotFound(error) {
  return (
    error?.$metadata?.httpStatusCode === 404 ||
    error?.name === 'NotFound' ||
    error?.name === 'NoSuchKey'
  );
}

function mappingKey(reference) {
  if (legacyBaseUrl && reference.startsWith('/')) {
    return new URL(reference, legacyBaseUrl).href;
  }
  return reference;
}

function localSourcePath(reference) {
  if (reference.startsWith('//')) {
    return null;
  }

  let decoded;
  try {
    const pathReference = reference.split(/[?#]/, 1)[0].replace(/^public\//, '/');
    decoded = decodeURIComponent(pathReference.startsWith('/') ? pathReference : `/${pathReference}`);
  } catch {
    return null;
  }

  const publicRoot = path.resolve(root, 'public');
  const candidate = path.resolve(publicRoot, `.${decoded}`);
  if (!candidate.startsWith(`${publicRoot}${path.sep}`)) {
    return null;
  }
  return candidate;
}

async function fetchLegacyImage(reference) {
  if (!legacyBaseUrl) {
    throw new Error('URL distante non migrée : définissez LEGACY_PUBLIC_BASE_URL.');
  }

  const url = new URL(reference, legacyBaseUrl);
  if (url.origin !== legacyBaseUrl.origin) {
    throw new Error('URL distante hors du domaine historique configuré.');
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) {
    throw new Error(`Téléchargement historique échoué (${response.status}).`);
  }

  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxImageSize) {
    throw new Error('Image distante supérieure à 5 Mo.');
  }
  if (!response.body) {
    throw new Error('Réponse distante vide.');
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalSize = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    totalSize += value.byteLength;
    if (totalSize > maxImageSize) {
      await reader.cancel();
      throw new Error('Image distante supérieure à 5 Mo.');
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks, totalSize);

  return {
    bytes,
    contentType: response.headers.get('content-type')?.split(';')[0].trim() || '',
    filename: path.basename(url.pathname),
  };
}

async function readSource(reference) {
  if (reference.startsWith('http://') || reference.startsWith('https://')) {
    return fetchLegacyImage(reference);
  }

  const localPath = localSourcePath(reference);
  if (localPath && existsSync(localPath)) {
    const bytes = await readFile(localPath);
    const extension = path.extname(localPath).toLowerCase();
    const contentType = [...allowedTypes.entries()].find(([, ext]) => `.${ext}` === extension)?.[0];
    return { bytes, contentType: contentType || '', filename: path.basename(localPath) };
  }

  if (legacyBaseUrl) {
    return fetchLegacyImage(reference);
  }

  throw new Error('Fichier local absent ou chemin historique non pris en charge.');
}

function getImageReferences(row) {
  const references = [];
  if (typeof row.image === 'string' && row.image) {
    references.push(row.image);
  }

  if (typeof row.images === 'string' && row.images.trim()) {
    try {
      const images = JSON.parse(row.images);
      if (Array.isArray(images)) {
        references.push(...images.filter((image) => typeof image === 'string' && image));
      } else if (typeof images === 'string') {
        references.push(images);
      }
    } catch {
      if (row.images.trim().startsWith('[')) {
        throw new Error(`Colonne images JSON invalide pour le produit ${row.id}.`);
      }
      references.push(row.images.trim());
    }
  } else if (Array.isArray(row.images)) {
    references.push(...row.images.filter((image) => typeof image === 'string' && image));
  }

  return [...new Set(references)];
}

async function main() {
  r2BaseUrl = parsePublicBaseUrl(requiredEnv('R2_PUBLIC_BASE_URL'), 'R2_PUBLIC_BASE_URL')
    .toString()
    .replace(/\/+$/, '');
  const databaseUrl = requiredEnv('TURSO_DATABASE_URL');
  const databaseToken = requiredEnv('TURSO_AUTH_TOKEN');
  const accountId = requiredEnv('R2_ACCOUNT_ID');
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error('R2_ACCOUNT_ID invalide.');
  }
  const accessKeyId = requiredEnv('R2_ACCESS_KEY_ID');
  const secretAccessKey = requiredEnv('R2_SECRET_ACCESS_KEY');
  const bucket = requiredEnv('R2_BUCKET');

  const database = createClient({ url: databaseUrl, authToken: databaseToken });
  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  const result = await database.execute('SELECT id, image, images FROM products ORDER BY id');
  let mapping = {};
  if (existsSync(outputPath)) {
    try {
      const previousMapping = JSON.parse(await readFile(outputPath, 'utf8'));
      if (typeof previousMapping !== 'object' || previousMapping === null || Array.isArray(previousMapping)) {
        throw new Error('Le mapping existant doit être un objet JSON.');
      }
      mapping = previousMapping;
    } catch {
      throw new Error('Le mapping existant est invalide; déplacez-le avant de relancer la migration.');
    }
  }
  const replacements = new Map();
  const failures = [];
  let uploaded = 0;
  let alreadyPresent = 0;
  let migratedReferences = 0;

  try {
    for (const row of result.rows) {
      const productId = String(row.id);
      for (const reference of getImageReferences(row)) {
        if (reference.startsWith('products/')) {
          continue;
        }

        const existingKey = replacements.get(reference);
        if (existingKey) {
          mapping[mappingKey(reference)] = publicUrlFor(existingKey);
          migratedReferences += 1;
          continue;
        }

        try {
          const source = await readSource(reference);
          const contentType = detectImageType(source.bytes, source.contentType);
          const filename = sanitizeFilename(source.filename, contentType);
          const sha256 = createHash('sha256').update(source.bytes).digest('hex');
          const key = `products/${productId}/${sha256}-${filename}`;
          let exists = false;

          try {
            const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
            exists =
              head.ContentLength === source.bytes.length &&
              head.Metadata?.sha256 === sha256;
          } catch (error) {
            if (!isNotFound(error)) {
              throw error;
            }
          }

          if (!exists) {
            await s3.send(
              new PutObjectCommand({
                Bucket: bucket,
                Key: key,
                Body: source.bytes,
                ContentLength: source.bytes.length,
                ContentType: contentType,
                Metadata: { sha256 },
              })
            );
            uploaded += 1;
          } else {
            alreadyPresent += 1;
          }

          mapping[mappingKey(reference)] = publicUrlFor(key);
          replacements.set(reference, key);
          migratedReferences += 1;
        } catch (error) {
          failures.push({ productId });
          console.error(`Image du produit ${productId}: ${error.message}`);
        }
      }
    }

    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(mapping, null, 2)}\n`, 'utf8');

    if (applyDatabase) {
      const hasImagesColumn = (await database.execute('PRAGMA table_info(products)')).rows.some(
        (column) => column.name === 'images'
      );

      for (const row of result.rows) {
        const replace = (value) =>
          typeof value === 'string' ? replacements.get(value) || value : value;
        const image = replace(row.image);
        let images = row.images;

        if (typeof images === 'string' && images.trim()) {
          try {
            const parsed = JSON.parse(images);
            if (Array.isArray(parsed)) {
              images = JSON.stringify(parsed.map(replace));
            } else if (typeof parsed === 'string') {
              images = replace(parsed);
            }
          } catch {
            if (images.trim().startsWith('[')) {
              throw new Error(`Colonne images JSON invalide pour le produit ${row.id}.`);
            }
            images = replace(images.trim());
          }
        } else if (Array.isArray(images)) {
          images = JSON.stringify(images.map(replace));
        }

        if (hasImagesColumn) {
          await database.execute({
            sql: 'UPDATE products SET image = ?, images = ? WHERE id = ?',
            args: [image, images ?? null, row.id],
          });
        } else if (image !== row.image) {
          await database.execute({
            sql: 'UPDATE products SET image = ? WHERE id = ?',
            args: [image, row.id],
          });
        }
      }
    }
  } finally {
    s3.destroy();
    database.close();
  }

  console.log(`Images téléversées : ${uploaded}`);
  console.log(`Images déjà présentes : ${alreadyPresent}`);
  console.log(`Références migrées : ${migratedReferences}`);
  console.log(`Mapping écrit : ${path.relative(root, outputPath)}`);
  console.log(`Base mise à jour : ${applyDatabase ? 'oui' : 'non (ajouter --apply-db pour appliquer)'}`);

  if (failures.length > 0) {
    console.error(`Références non migrées : ${failures.length}. Corrigez-les puis relancez le script.`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'La migration a échoué.');
  process.exitCode = 1;
});
