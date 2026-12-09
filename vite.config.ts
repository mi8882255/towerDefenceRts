import { defineConfig } from 'vite';
// @ts-ignore -- plain ESM (runs under node directly too); not part of the tsc project
import { relayPlugin } from './server/relay.mjs';

export default defineConfig({
  base: './',
  plugins: [relayPlugin()],
  test: { include: ['tests/**/*.test.ts', 'src/**/*.test.ts'] },
} as any);
