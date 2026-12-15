import { NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { createProductImageUpload, R2ConfigurationError } from '@/lib/r2';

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

    const { ownerId, filename, contentType, size, checksumSha256 } = body as Record<
      string,
      unknown
    >;
    if (
      typeof ownerId !== 'string' ||
      typeof filename !== 'string' ||
      typeof contentType !== 'string' ||
      typeof size !== 'number' ||
      typeof checksumSha256 !== 'string'
    ) {
      return NextResponse.json({ error: 'Informations d’image invalides.' }, { status: 400 });
    }

    const upload = await createProductImageUpload({
      ownerId,
      filename,
      contentType,
      size,
      checksumSha256,
    });

    return NextResponse.json(upload);
  } catch (error) {
    if (error instanceof R2ConfigurationError) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (error instanceof Error && /invalide|autorisés|5 Mo/.test(error.message)) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    const code =
      error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
        ? error.name
        : 'R2_SIGNING_FAILED';
    console.error('Échec de préparation de l’upload R2', { code });
    return NextResponse.json(
      { error: 'Impossible de préparer le téléversement R2.', code },
      { status: 500 }
    );
  }
}
