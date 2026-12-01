import { defineConfig } from 'vite';

const apiTarget = process.env.API_TARGET ?? 'http://127.0.0.1:3001';

export default defineConfig({
  resolve: {
    alias: { '@belgiantrain/shared': new URL('../shared/src/index.ts', import.meta.url).pathname },
  },
  // MapLibre v6 spawns its worker relative to import.meta.url; pre-bundling breaks that URL.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  worker: { format: 'es' },
  server: {
    proxy: {
      '/api': apiTarget,
      '/ws': { target: apiTarget.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: { target: 'es2022' },
});
