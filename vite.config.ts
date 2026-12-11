import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// public/ ?抒? manifest.json?locales?cons ??璅??鋆賢 dist/
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        preview: resolve(import.meta.dirname, 'preview.html'),
        'service-worker': resolve(import.meta.dirname, 'src/background/service-worker.ts'),
        'capture-page': resolve(import.meta.dirname, 'src/background/page-scripts.ts'),
      },
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});

