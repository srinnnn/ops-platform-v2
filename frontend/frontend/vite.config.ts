import { defineConfig } from 'vitest/config';
import { readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';

function loopbackTarget(target: string, originOnly = false) {
  const parsed=new URL(target);
  if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname) || !['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Local development proxy must target loopback');
  if (originOnly && (parsed.pathname !== '/' || parsed.search || parsed.hash)) throw new Error('P3 development proxy requires a loopback origin without a path, query or fragment');
  return originOnly ? parsed.origin : target;
}

export default defineConfig(({command,mode})=>{
  const target=loopbackTarget(process.env.PORTAL_CORE_TARGET || 'http://127.0.0.1:19444');
  const p4=process.env.PORTAL_P4_TARGET && loopbackTarget(process.env.PORTAL_P4_TARGET);
  const p3=command==='serve' && process.env.PORTAL_P3_TARGET && loopbackTarget(process.env.PORTAL_P3_TARGET,true);
  const cert=process.env.PORTAL_TLS_CERT,key=process.env.PORTAL_TLS_KEY;
  if(command==='serve' && mode!=='test' && (!cert || !key)) throw new Error('PORTAL_TLS_CERT and PORTAL_TLS_KEY are required. See docs/DEVELOPMENT.md; insecure auth fallback is disabled.');
  return {plugins:[{
      name:'local-functions-routes',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const path = new URL(request.url || '/', 'http://localhost').pathname;
          if (/^\/workbench\/p2\/(?:api|dam\/api)\//.test(path) || path === '/workbench/p2/auth/me') {
            response.writeHead(503, {'Content-Type':'application/json','Cache-Control':'no-store'});
            response.end('{"code":"P2_ROUTING_NOT_CONFIGURED"}');
            return;
          }
          if (/^\/(?:p1|workbench)(?:\/|$)/.test(path) &&
              !/^\/p1\/[^/]+\/[^/]+\/api\//.test(path)) {
            response.writeHead(404).end();
            return;
          }
          next();
        });
        if (!p4) for (const prefix of ['/api/p4/', '/p1/']) server.middlewares.use(prefix, (_request, response) => {
          response.writeHead(503, {'Content-Type':'application/json','Cache-Control':'no-store'});
          response.end('{"code":"P4_ROUTING_NOT_CONFIGURED"}');
        });
        if (!p3) server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith('/api/p3/v1/')) { next(); return; }
          response.writeHead(503, {'Content-Type':'application/json','Cache-Control':'no-store'});
          response.end('{"code":"API_ROUTING_NOT_CONFIGURED"}');
        });
      },
    },{
      name:'portal-static-files',
      apply:'build',
      writeBundle({dir}) {
        const output=resolve(dir ?? 'dist');
        const assets=resolve(__dirname,'public');
        const release=JSON.parse(readFileSync(resolve(__dirname,'src/downloads/chromeRelease.json'),'utf8'));
        if (!/^\d{1,5}(?:\.\d{1,5}){2}$/.test(release.version) || !/^[a-f0-9]{64}$/.test(release.sha256) ||
            release.path!=='/assets/review-extension/Review-SIT-'+release.version+'-'+release.sha256.slice(0,12)+'.zip')
          throw new Error('浏览器插件下载信息不完整，请重新核对打包结果。');
        const archive=release.path.slice(1);
        const bytes=readFileSync(resolve(assets,archive));
        if (createHash('sha256').update(bytes).digest('hex')!==release.sha256)
          throw new Error('插件文件与下载页登记不一致。');
        mkdirSync(dirname(resolve(output,archive)),{recursive:true});
        copyFileSync(resolve(assets,archive),resolve(output,archive));
        copyFileSync(resolve(assets,'review-extension.json'),resolve(output,'review-extension.json'));
        copyFileSync(resolve(__dirname,'THIRD_PARTY_NOTICES.md'),resolve(output,'THIRD_PARTY_NOTICES.md'));
      },
    }],
    server:{host:'127.0.0.1',port:19443,strictPort:true,https:cert&&key?{cert:readFileSync(cert),key:readFileSync(key)}:undefined,proxy:{
      '/api/core':{target,changeOrigin:false},
      '/__synthetic_oidc':{target,changeOrigin:false},
      ...(p3 ? {'/api/p3/v1/':{target:p3,changeOrigin:false,followRedirects:false}} : {}),
      ...(p4 ? {'/api/p4/':{target:p4,changeOrigin:false},'/p1/':{target:p4,changeOrigin:false}} : {}),
    }},
      build:{sourcemap:false,copyPublicDir:false},
    test:{environment:'jsdom',setupFiles:[resolve(__dirname,'src/test/setup.ts')],restoreMocks:true},
  };
});
