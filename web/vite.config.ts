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
  build: {
    target: 'es2022',
    // Vendors change far less often than app code; separate chunks keep them cached across
    // deploys. deck.gl is only reached through the dynamic trains import, so it stays lazy.
    chunkSizeWarningLimit: 1100,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Without this, Rollup hoists Vite's preload helper into the deck chunk (luma.gl's
          // lazy imports use it too) and the entry would statically pull in all of deck.gl.
          if (id.includes('vite/preload-helper')) return 'preload';
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/](maplibre-gl|pmtiles)[\\/]/.test(id)) return 'maplibre';
          if (/[\\/]@(deck\.gl|luma\.gl|loaders\.gl|math\.gl|probe\.gl)[\\/]/.test(id)) return 'deck';
          return undefined;
        },
      },
    },
  },
});
