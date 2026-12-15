# Product image storage on Cloudflare R2

## Environment

Copy the R2 variable names from `.env.example` into `.env.local` and Vercel's
Environment Variables. Add real credentials only to those secret stores; never
commit them. The bucket name and public base URL are configurable. `R2_PUBLIC_BASE_URL`
must be the HTTPS public base URL for the bucket (the current `r2.dev` test URL
or a custom domain later).

`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, and
`R2_PUBLIC_BASE_URL` are required for new uploads. The migration script also
requires the existing `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` settings.
Set `LEGACY_PUBLIC_BASE_URL` if an existing database reference must be fetched
from the old website, or if relative references should appear as absolute old
URLs in the mapping. Remote downloads are restricted to that HTTPS origin.

## Upload flow and image validation

Product image uploads are authorized by the existing admin session. The server
creates short-lived R2 PUT URLs with signed content type and length; the browser
sends files directly to R2 so a 5 MB image does not have to pass through a Vercel function. Only
JPEG, PNG, and WebP files up to 5 MiB are accepted. Object keys use
`products/{productId-or-draftId}/{sha256}-{sanitized-filename}`. R2 keys, rather
than public URLs, are saved in Turso. Public URLs are derived at runtime from
`R2_PUBLIC_BASE_URL`. After each upload, the server reads the object back and
verifies its SHA-256 and actual image signature before returning the key.

The browser never receives an R2 access key or secret key. Presigned upload
URLs expire after five minutes. Do not log them or share them; they grant
temporary write access to one object.

## R2 CORS

In the R2 bucket settings, configure CORS with the exact origins serving the
site. Replace the example origins with the local, Vercel, and custom-domain
origins actually used; do not use `*` in production.

```json
[
  {
    "AllowedOrigins": [
      "http://localhost:3000",
      "https://your-project.vercel.app",
      "https://your-custom-domain.example"
    ],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

The public bucket URL must be enabled for reads. The current repository does not
set a Content Security Policy. If one is added later, allow the R2 public host
in `img-src` and the R2 S3 endpoint in `connect-src` for presigned PUT requests.
Cloudflare describes `r2.dev` as a non-production endpoint; use a custom domain
for production caching and edge access controls. See
[R2 public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/).

## Local verification

1. Add the R2 environment variables to `.env.local`, then start the app with
   `npm.cmd run dev`.
2. Sign in as an administrator, create a product, and select a JPEG, PNG, or
   WebP file no larger than 5 MiB. The browser's network panel should show a
   presign request to the app followed by a PUT to R2.
3. Check that the product is persisted and the API returns a public image URL:

   ```powershell
   Invoke-RestMethod http://localhost:3000/api/products |
     Where-Object { $_.name -eq "Nom du produit" } |
     Select-Object name,image
   ```

4. Open `/produit/{id}` and check that the image displays. To check the public
   object independently:

   ```powershell
   Invoke-WebRequest -Method Head -Uri "URL_R2_RENVOYEE_PAR_L_API"
   ```

5. To migrate current product references and write a URL mapping without
   changing Turso:

   ```powershell
   npm.cmd run migrate:r2:products
   ```

   Review `scripts/r2-product-mapping.json`; rerunning is safe. Add `-- --apply-db`
   to update the product `image` and `images` references in Turso after reviewing
   the mapping:

   ```powershell
   npm.cmd run migrate:r2:products -- --apply-db
   ```

## Vercel and operational notes

In the Vercel project dashboard, add the R2 variables
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, and
`R2_PUBLIC_BASE_URL` for the appropriate environments. The existing app also
requires `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Use no Vercel CLI for this
setup. Set `R2_PUBLIC_BASE_URL` for the production environment before building
so Next.js includes the correct image host in `images.remotePatterns`.

Keep the R2 bucket public only for objects intended for public display. Limit
the API token to this bucket, rotate it if exposed, and keep the database
migration's `--apply-db` option explicit. The public URL is not a secret.

Cloudflare's published **Standard** free tier currently includes 10 GB-month
of storage, 1 million Class A operations, and 10 million Class B operations per
month; internet egress is free. Infrequent Access has no free tier. Each
migration upload is a Class A operation, and each upload verification performs
a `HeadObject` and `GetObject` (Class B); public image reads are Class B as
well. Storage or requests above the included allowance are billed. The pricing
page also notes a Standard storage price change to $0.0185/GB-month for new
pay-as-you-go subscriptions starting January 1, 2027 (subscriptions begun
before then retain $0.015 until March 15, 2027). See the
[current Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)
before production traffic. Vercel's Next image optimization can incur its own
usage costs even though R2 egress is free.
