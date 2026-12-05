/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  images: {
    unoptimized: true
  },
  experimental: {
    serverComponentsExternalPackages: [
      '@distube/ytdl-core',
      'bgutils-js',
      'googlevideo',
      'jsdom',
      'meriyah',
    ],
    outputFileTracingIncludes: {
      '/api/yt/**': ['./node_modules/@distube/ytdl-core/**/*'],
    },
  },
};

export default nextConfig;
