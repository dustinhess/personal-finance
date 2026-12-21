/**
 * Vite configuration for building the Personal Finance MCP App UI into a single
 * self-contained HTML file (`dist/app.html`) compatible with Antigravity's strict
 * MCP App Content Security Policy (`default-src 'none'`).
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/ui'),
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: false,
    target: 'es2022',
    minify: true,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/ui/app.html'),
    },
  },
});
