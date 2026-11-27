import {defineConfig} from 'vite';

export default defineConfig({
  define:{'process.env.NODE_ENV':JSON.stringify('production')},
  build:{outDir:'dist',emptyOutDir:false,lib:{entry:'src/widget.tsx',name:'RitualsPriceAuditWidget',
    formats:['iife'],fileName:()=> 'widget.js'},rollupOptions:{output:{inlineDynamicImports:true}}}
});
