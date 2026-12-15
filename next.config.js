/** @type {import('next').NextConfig} */
const r2PublicBaseUrl = process.env.R2_PUBLIC_BASE_URL;
const r2RemotePattern = r2PublicBaseUrl
  ? (() => {
      const url = new URL(r2PublicBaseUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('R2_PUBLIC_BASE_URL doit être une URL HTTPS publique sans paramètres.');
      }
      const basePath = url.pathname.replace(/\/+$/, '');
      return {
        protocol: 'https',
        hostname: url.hostname,
        port: url.port,
        pathname: `${basePath}/products/**`,
        search: '',
      };
    })()
  : null;

const nextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
      {
        protocol: 'https',
        hostname: 'randomuser.me',
      },
      ...(r2RemotePattern ? [r2RemotePattern] : []),
    ],
  },
};

module.exports = nextConfig;