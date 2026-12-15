import { getPublicUrl, getR2KeyFromPublicUrl } from '@/lib/r2';

export function toPublicProductImage(value: unknown): unknown {
  if (typeof value !== 'string' || !value) {
    return value;
  }

  return value.startsWith('products/') ? getPublicUrl(value) : value;
}

export function toStoredProductImage(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }

  return getR2KeyFromPublicUrl(value) ?? value;
}

export function toPublicProductRecord<
  T extends Record<string, unknown> & { image?: unknown; images?: unknown },
>(product: T): T {
  const record = { ...product };
  record.image = toPublicProductImage(record.image);

  if (typeof record.images === 'string') {
    try {
      const images: unknown = JSON.parse(record.images);
      if (Array.isArray(images)) {
        record.images = JSON.stringify(images.map(toPublicProductImage));
      }
    } catch {
      // Keep legacy non-JSON values unchanged.
    }
  } else if (Array.isArray(record.images)) {
    record.images = record.images.map(toPublicProductImage);
  }

  return record;
}

export function toStoredProductImages(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(toStoredProductImage);
  }

  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return JSON.stringify(parsed.map(toStoredProductImage));
      }
    } catch {
      // Keep legacy non-JSON values unchanged.
    }
  }

  return value;
}
