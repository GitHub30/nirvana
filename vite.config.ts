import { defineConfig } from 'vitest/config';

// GitHub Pages project site: https://github30.github.io/nirvana/
export default defineConfig({
  base: '/nirvana/',
  oxc: {
    jsx: { runtime: 'automatic', importSource: 'preact' },
  },
  build: {
    target: 'es2020',
    cssCodeSplit: false,
    modulePreload: false,
    assetsInlineLimit: 0,
    sourcemap: false,
    reportCompressedSize: true,
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'worker/test/**/*.test.ts'],
    environment: 'node',
  },
});
