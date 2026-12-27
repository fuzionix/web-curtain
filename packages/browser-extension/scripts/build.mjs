import { cpSync, existsSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const distDir = resolve(pkgRoot, 'dist');
const engineEntry = resolve(pkgRoot, '../curtain-engine/src/index.ts');

async function runBuild() {
  rmSync(distDir, { recursive: true, force: true });

  // 1. Build React + Tailwind + Shadcn Popup UI into dist/popup.html + dist/assets/*
  await build({
    configFile: false,
    root: resolve(pkgRoot, 'src/popup'),
    base: './',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': resolve(pkgRoot, 'src/popup'),
        '@web-curtain/engine': engineEntry,
      },
    },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      sourcemap: true,
      target: 'es2022',
      rollupOptions: {
        input: resolve(pkgRoot, 'src/popup/index.html'),
      },
    },
  });

  // Rename generated index.html to popup.html to match manifest.json default_popup.
  const builtIndex = resolve(distDir, 'index.html');
  const builtPopup = resolve(distDir, 'popup.html');
  if (existsSync(builtIndex)) {
    renameSync(builtIndex, builtPopup);
  }

  // 2. Build Manifest V3 background service worker (ES module).
  await build({
    configFile: false,
    resolve: {
      alias: {
        '@web-curtain/engine': engineEntry,
      },
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: true,
      target: 'es2022',
      lib: {
        entry: resolve(pkgRoot, 'src/background/index.ts'),
        formats: ['es'],
        fileName: () => 'background.js',
      },
    },
  });

  // 3. Build self-contained IIFE content script (inlines @web-curtain/engine with zero chunk imports).
  await build({
    configFile: false,
    resolve: {
      alias: {
        '@web-curtain/engine': engineEntry,
      },
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: true,
      target: 'es2022',
      lib: {
        entry: resolve(pkgRoot, 'src/content/index.ts'),
        name: 'WebCurtainContent',
        formats: ['iife'],
        fileName: () => 'content.js',
      },
    },
  });

  // 4. Copy manifest.json and extension icons into dist/.
  cpSync(resolve(pkgRoot, 'public'), distDir, { recursive: true });
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
