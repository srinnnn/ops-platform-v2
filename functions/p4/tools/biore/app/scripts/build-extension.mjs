import {build} from 'esbuild';
import {mkdir,copyFile,writeFile} from 'node:fs/promises';
await mkdir('extension/dist',{recursive:true});
for(const entry of ['worker','popup']) await build({entryPoints:[`extension/src/${entry}.ts`],outfile:`extension/dist/${entry}.js`,bundle:true,format:entry==='worker'?'esm':'iife',target:'chrome125'});
for(const name of ['manifest.json','popup.html']) await copyFile(`extension/${name}`,`extension/dist/${name}`);
await writeFile('extension/dist/icon.svg','<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="28" fill="#174f43"/><path d="m30 66 22 22 46-48" stroke="white" stroke-width="12" fill="none"/></svg>');
