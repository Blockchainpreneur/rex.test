import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@rexfun/shared'],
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
