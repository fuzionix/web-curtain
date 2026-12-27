import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Dev server configuration for previewing and iterating on the React/Tailwind/Shadcn Popup UI.
 * Production Manifest V3 builds run via scripts/build.mjs to produce popup, background, and IIFE content bundles.
 */
export default defineConfig({
  root: resolve(__dirname, 'src/popup'),
  plugins: [react(), tailwindcss()],
  server: {
    port: 5175,
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/popup'),
      '@web-curtain/engine': resolve(__dirname, '../curtain-engine/src/index.ts'),
    },
  },
});
