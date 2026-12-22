import {randomUUID} from 'node:crypto';

// One foreground operator authorizes one browser during startup. The handoff stays
// in local IPC and in the same-origin POST, never in a URL, file, report or console.
export function localSession(port) {
  const origin='http://127.0.0.1:'+port;
  const key='__Host-rapido-'+port;
  let handoff=randomUUID();
  let session;
  const expires=Date.now()+60000;
  function owns(req) {
    return !!session && (req.headers.cookie||'').split(';').some(s=>s.trim()===key+'='+session);
  }
  return {
    ready(){return {port,mode:'LOCAL',handoff};},
    guard(req,res){
      const fail=()=>{
        res.writeHead(403,{'Content-Type':'text/plain; charset=utf-8'});
        res.end('请在已授权的本机 Ego 浏览器中打开复查工作台。');
        return false;
      };
      if(req.url==='/__rapido/start'){
        if(req.method==='GET'){
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
          res.end('<!doctype html><title>本机复查工作台</title>正在连接本机复查工作台…');
        }else if(req.method==='POST'&&handoff&&Date.now()<=expires&&req.headers.origin===origin&&
          req.headers['x-rapido-handoff']===handoff){
          handoff=null;
          session=randomUUID();
          res.setHeader('Set-Cookie',key+'='+session+'; HttpOnly; SameSite=Strict; Secure; Path=/');
          res.writeHead(204);res.end();
        }else return fail();
        return false;
      }
      if(req.url.startsWith('/__fixture/')||req.url==='/__preview')return fail();
      // Cross-site top-level links do not carry Strict cookies on the first navigation.
      if(req.method==='GET' && req.url.startsWith('/workspace/'))return true;
      return owns(req)||fail();
    },
    close(){handoff=null;session=null;},
  };
}
