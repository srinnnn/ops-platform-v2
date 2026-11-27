import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import {copyFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('.',import.meta.url));
export default defineConfig({
  base: './',
  plugins:[{name:'copy-extension-manifest',closeBundle(){copyFileSync(resolve(root,'manifest.json'),resolve(root,'dist/manifest.json'));}}],
  build: { outDir: 'dist', emptyOutDir: true, rollupOptions: { input: {
    panel: resolve(root, 'panel.html'), background: resolve(root, 'src/background.ts')
  }, output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' } } },
});
