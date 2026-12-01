import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: { '@belgiantrain/shared': new URL('../shared/src/index.ts', import.meta.url).pathname },
  },
  // MapLibre v6 spawns its worker relative to import.meta.url; pre-bundling breaks that URL.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  worker: { format: 'es' },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:3001',
      '/ws': { target: 'ws://127.0.0.1:3001', ws: true },
    },
  },
  build: { target: 'es2022' },
});
