import { NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { deleteImage, getPublicUrl, verifyProductImageUpload } from '@/lib/r2';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET });
  if (!token || token.role !== 'admin') {
    return NextResponse.json({ error: 'Non autorisé' }, { status: 401 });
  }

  try {
    const body: unknown = await request.json();
    if (typeof body !== 'object' || body === null) {
      return NextResponse.json({ error: 'Requête invalide.' }, { status: 400 });
    }

    const { ownerId, key, contentType, size, checksumSha256 } = body as Record<string, unknown>;
    if (
      typeof ownerId !== 'string' ||
      typeof key !== 'string' ||
      typeof contentType !== 'string' ||
      typeof size !== 'number' ||
      typeof checksumSha256 !== 'string'
    ) {
      return NextResponse.json({ error: 'Informations d’image invalides.' }, { status: 400 });
    }

    const valid = await verifyProductImageUpload({
      ownerId,
      key,
      contentType,
      size,
      checksumSha256,
    });
    if (!valid) {
      await deleteImage(key);
      return NextResponse.json({ error: 'Le fichier téléversé ne correspond pas aux validations.' }, { status: 400 });
    }

    return NextResponse.json({ key, url: getPublicUrl(key) });
  } catch {
    return NextResponse.json({ error: 'Impossible de vérifier le fichier téléversé.' }, { status: 500 });
  }
}
