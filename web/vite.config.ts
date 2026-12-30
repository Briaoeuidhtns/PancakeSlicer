import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { demoBuild } from './demo-build.ts';
import { bundleReport } from './bundle-report.ts';
import { optionAssets } from './option-assets.ts';
import { orcaAssets } from './orca-assets.ts';
import { licenceNotices } from './licence-notices.ts';
import { bambuChecks } from './bambu-checks.ts';
import { devCompression } from './dev-compression.ts';
import { buildCompression } from './build-compression.ts';
import { buildStartup, devStartup, startupGroups } from './dev-startup.ts';
import { devBuildSwitch } from './dev-build-switch.ts';
import { devServiceWorkerReset } from './dev-sw-reset.ts';
import { fileURLToPath } from 'node:url';

export default defineConfig(({ mode, command }) => ({
  base: command === 'build' ? './' : '/',
  plugins: [
    mode === 'demo' && demoBuild(),
    mode === 'browser' && {
      name: 'browser-entry',
      transformIndexHtml: {
        order: 'pre',
        handler: (html) => html.replace(/\s*<link rel="preload" href="\.?\/api\/[^>]+>/g, '')
          .replace('/src/bootstrap.ts', '/src/browser/bootstrap.ts'),
      },
    },
    devServiceWorkerReset(), devCompression(), devBuildSwitch(), devStartup(), buildStartup(), react(),
    orcaAssets(), optionAssets(), bambuChecks(), bundleReport(), licenceNotices(),
    mode !== 'demo' && mode !== 'browser' && buildCompression(),
  ],
  preview: mode === 'browser' ? {
    proxy: {},
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
  } : undefined,
  worker: { format: 'es', plugins: () => [...(mode === 'demo' ? [demoBuild()] : []), optionAssets(false), licenceNotices(false)] },
  server: {
    port: 20120,
    strictPort: true,
    host: '127.0.0.1',
    allowedHosts: [],
    fs: { allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../server/method_capabilities.json', import.meta.url))] },
    proxy: {
      '/api': {
        target: process.env.ORCA_API ?? 'http://127.0.0.1:20198', changeOrigin: true,
        configure: (proxy, options) => proxy.on('proxyReq', (proxyReq, req) => {
          const origin = req.headers.origin;
          if (origin && URL.canParse(origin) && new URL(origin).host === req.headers.host) proxyReq.setHeader('origin', new URL(String(options.target)).origin);
        }),
      },
    },
  },
  build: {
    outDir: mode === 'browser' ? 'dist-browser' : mode === 'demo' ? 'dist-demo' : 'dist',
    target: ['chrome109', 'edge109', 'firefox115', 'safari16.4'],
    cssTarget: ['chrome109', 'edge109', 'firefox115', 'safari16.4'],
    chunkSizeWarningLimit: 1000,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'three', test: /node_modules[\\/]three[\\/]build[\\/]three\.core\.js/ },
            ...startupGroups,
          ],
        },
      },
    },
  },
}));
