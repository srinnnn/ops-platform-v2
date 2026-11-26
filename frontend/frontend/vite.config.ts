import { defineConfig } from 'vitest/config';
import { readFileSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';

function loopbackTarget(target: string) {
  const parsed=new URL(target);
  if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname) || !['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Local development proxy must target loopback');
  return target;
}

export default defineConfig(({command,mode})=>{
  const target=loopbackTarget(process.env.PORTAL_CORE_TARGET || 'http://127.0.0.1:19444');
  const p4=process.env.PORTAL_P4_TARGET && loopbackTarget(process.env.PORTAL_P4_TARGET);
  const cert=process.env.PORTAL_TLS_CERT,key=process.env.PORTAL_TLS_KEY;
  if(command==='serve' && mode!=='test' && (!cert || !key)) throw new Error('PORTAL_TLS_CERT and PORTAL_TLS_KEY are required. See docs/DEVELOPMENT.md; insecure auth fallback is disabled.');
  return {plugins:[{
      name:'local-p4-route',
      configureServer(server) {
        if (!p4) for (const prefix of ['/api/p4/', '/p1/']) server.middlewares.use(prefix, (_request, response) => {
          response.writeHead(503, {'Content-Type':'application/json','Cache-Control':'no-store'});
          response.end('{"code":"P4_ROUTING_NOT_CONFIGURED"}');
        });
      },
    },{
      name:'portal-third-party-notices',
      apply:'build',
      writeBundle({dir}) {
        copyFileSync(resolve(__dirname,'THIRD_PARTY_NOTICES.md'), resolve(dir ?? 'dist','THIRD_PARTY_NOTICES.md'));
      },
    }],
    server:{host:'127.0.0.1',port:19443,strictPort:true,https:cert&&key?{cert:readFileSync(cert),key:readFileSync(key)}:undefined,proxy:{
      '/api/core':{target,changeOrigin:false},
      '/__synthetic_oidc':{target,changeOrigin:false},
      ...(p4 ? {'/api/p4/':{target:p4,changeOrigin:false},'/p1/':{target:p4,changeOrigin:false}} : {}),
    }},
    build:{sourcemap:false},
    test:{environment:'jsdom',setupFiles:[resolve(__dirname,'src/test/setup.ts')],restoreMocks:true},
  };
});
