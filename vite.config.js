import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function offlineServiceWorker() {
  return {
    name: 'notypad-offline-service-worker',
    apply: 'build',
    closeBundle() {
      const outDir = path.resolve('dist');
      const files = [];
      const walk = (dir, prefix = '') => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          const rel = path.posix.join(prefix, entry.name);
          if (entry.isDirectory()) walk(abs, rel);
          else if (rel !== 'service-worker.js') files.push(`./${rel}`);
        }
      };
      walk(outDir);
      const precache = ['./', ...files].filter((v, i, a) => a.indexOf(v) === i);
      const buildHasher = crypto.createHash('sha256');
      for (const relative of files) {
        buildHasher.update(relative).update(fs.readFileSync(path.join(outDir, relative)));
      }
      const buildId = buildHasher.digest('hex').slice(0, 12);
      const source = fs.readFileSync(path.resolve('src/service-worker.js'), 'utf8')
        .replace('__PRECACHE_URLS__', JSON.stringify(precache))
        .replace('__BUILD_ID__', buildId);
      fs.writeFileSync(path.join(outDir, 'service-worker.js'), source);
    }
  };
}

export default defineConfig({
  base: './',
  plugins: [offlineServiceWorker()],
  build: {
    target: 'es2022',
    sourcemap: false,
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/@firebase/')) return 'firebase-core';
          if (id.includes('/node_modules/firebase/')) return 'firebase-sdk';
        }
      }
    }
  },
  server: { host: '0.0.0.0' },
  preview: { host: '0.0.0.0' }
});
