import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@rexfun/shared'],
  // pnpm monorepo: trace server files from the workspace root so prebuilt
  // deploys resolve the hoisted node_modules/.pnpm store.
  outputFileTracingRoot: new URL('../..', import.meta.url).pathname,
  webpack: (config) => {
    // @rexfun/shared uses NodeNext ".js" specifiers; map them back to .ts
    // when webpack consumes the raw workspace source.
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      '.js': ['.ts', '.tsx', '.js'],
    };
    return config;
  },
};

export default nextConfig;
