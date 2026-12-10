import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  images: {
    // Scraped product images (Adafruit / SparkFun / Pololu / Seeed) are served as-is.
    unoptimized: true,
  },
  outputFileTracingIncludes: {
    '/api/catalog': ['./src/data/generated-catalog.json'],
    '/api/import-part': ['./src/data/generated-catalog.json'],
  },
};

export default nextConfig;
