import { defineConfig } from 'vite';
export default defineConfig({
  base: './',
  test: { include: ['tests/**/*.test.ts', 'src/**/*.test.ts'] },
} as any);
