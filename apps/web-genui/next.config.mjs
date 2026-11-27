/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  webpack: (config) => {
    // 源码内部统一用 `.js` 后缀引用 TS 模块（Node ESM 单测需要），
    // 但 webpack 默认不会把 './x.js' 解析到 'x.ts'，必须显式声明别名。
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      '.js': ['.ts', '.tsx', '.js']
    };
    return config;
  }
};

export default nextConfig;