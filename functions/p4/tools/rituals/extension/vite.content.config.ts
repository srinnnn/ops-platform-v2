import {defineConfig} from 'vite';

// Manifest content scripts run as classic scripts, so each must bundle its own imports.
export default defineConfig(({mode})=>{
  if(!['mini','wechat'].includes(mode))throw new Error('Unknown content script');
  return {build:{outDir:'dist',emptyOutDir:false,lib:{entry:`src/${mode}.ts`,name:`Rituals${mode}`,
    formats:['iife'],fileName:()=>`${mode}.js`},rollupOptions:{output:{inlineDynamicImports:true}}}};
});
