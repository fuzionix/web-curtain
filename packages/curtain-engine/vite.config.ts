import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig(({ command }) => {
  if (command === 'serve') {
    return {
      root: resolve(__dirname, 'playground'),
      server: {
        port: 5173,
      },
      resolve: {
        alias: {
          '@web-curtain/engine': resolve(__dirname, 'src/index.ts'),
        },
      },
    };
  }

  return {
    build: {
      lib: {
        entry: resolve(__dirname, 'src/index.ts'),
        name: 'CurtainEngine',
        fileName: (format) => (format === 'es' ? 'curtain-engine.js' : 'curtain-engine.cjs'),
        formats: ['es', 'cjs'],
      },
      sourcemap: true,
      target: 'es2022',
    },
  };
});
