/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ['pg'],
  eslint: { ignoreDuringBuilds: true },
};
module.exports = nextConfig;
