import {handleFeedback} from './feedback-preview.mjs';
import {platformTasks} from './platform-tasks.mjs';
import {executionTiming} from './execution-timing.mjs';
import {fieldDictionaryPreview} from './field-dictionary-preview.mjs';
import {createAutomationApi} from './automation-api.mjs';
import {createAnfPreview} from './anf-preview.mjs';
import { createDailyPreview } from './daily-preview.mjs';
import { searchPreviewAssets } from './asset-preview.mjs';
import { handleConfigPreview } from './config-preview.mjs';
import {reviewFixture} from './review-fixture.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const rolePage = await readFile(new URL('./roles.html',import.meta.url),'utf8');
const ensure = process.argv[2] === '--ensure';
const dist = resolve(process.argv[ensure ? 3 : 2] ?? fileURLToPath(new URL('./dist', import.meta.url)));
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const biore = 'f394db42f21dc0b14546113c6bad3224';
const reviewApp = 'p4-biore-review';
const dailyPrefix = '/p1/' + biore + '/p1-biore-daily-report/';
const dailyFiles = new Map();
for (const name of ['index.html', 'styles.css', 'workbench.mjs', 'client.mjs']) {
  let contents;
  try {
    contents = await readFile(new URL('./daily-report/' + name, import.meta.url));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    contents = await readFile(new URL('../../../functions/biore-daily-report前端/public/' + name, import.meta.url));
  }
  dailyFiles.set(name, contents);
}
const alternate = 'synthetic-brand';
const observationFile = process.env.WORKSTATION_RAPIDO_OBSERVATION;
if (observationFile) throw new Error('该预览需要原版业务工具，请在原专项版本中运行。');
const standardDir = process.env.WORKSTATION_RAPIDO_STANDARD_DIR;
if (ensure && (standardDir || observationFile || process.env.WORKSTATION_RAPIDO_CORE_FIXTURE))
  throw new Error('专用复查服务不能复用通用验收实例。');
if (standardDir && (observationFile || process.env.WORKSTATION_RAPIDO_CORE_FIXTURE))
  throw new Error('标准文件比对须单独启动。');
const standards = standardDir ? await (await import('./rapido-standard.mjs')).startStandards(standardDir) : null;
const privateReview = standards?.mode==='LOCAL' ? (await import('./rapido-local-session.mjs')).localSession : null;
if(privateReview && !process.send)throw new Error('请从已授权的本机复查会话启动。');
if (observationFile && process.env.WORKSTATION_RAPIDO_CORE_FIXTURE)
  throw new Error('实店只读报告与模拟商城请分别启动。');
const observation = observationFile ? (await import('./rapido-observation.mjs')).observationHandler(
  observationFile, process.env.WORKSTATION_RAPIDO_OBSERVATION_SHA256) : null;
const promotionPreview = process.env.WORKSTATION_RAPIDO_CORE_FIXTURE && !ensure
  ? (await import('./rapido-preview.mjs')).createPromotionPreview() : null;
const employee = 'fixture-employee';
const adminEmployee = 'fixture-admin';
const brands = [
  { brand_id: biore, name: '碧柔', status: 'ACTIVE', revision: 1, access_epoch: 1 },
  { brand_id:'demo-anta', name:'安踏（合成）', status:'ACTIVE',revision:1,access_epoch:1 },
  { brand_id: alternate, name: '合成品牌', status: 'ACTIVE', revision: 1, access_epoch: 1 }
];
const configBrands = [
  ['842552234f8c9496f6c55ba2359ae221','RAPIDO','p3-rapido-promotion','常规促销','rapido-promotion-previews'],
  ['b3fcfcc319ba669fae2a92780cc62601','BAPE','p3-bape-price-adjustment','价格调整预览','bape-price-previews'],
  ['e4df136a99874a164cf5910e8f8921c9','ANF','p3-anf-hco-new-product-sort','新品排序预览','anf-hco-sort-previews'],
  ['ac21743329a6a4f80f7be4438c19c5ef','HCO','p3-anf-hco-new-product-sort','新品排序预览','anf-hco-sort-previews'],
];
for (const [brand_id,name] of configBrands) brands.push({ brand_id,name,status:'ACTIVE',revision:1,access_epoch:1 });
function applications(brand,isAdmin) {
  const entry = (module_id, application_id, name, actions) => ({module_id,application_id,name,actions,active:true,revision:1});
  const config = configBrands.find(([id]) => id === brand);
  if (brand === 'demo-anta') return [entry('P2','demo-anta-assets','按货号查询素材',['view','asset.search'])];
  if (config) {
    const apps=[entry('P3',config[2],config[3],['view'])];
    if(config[1]==='RAPIDO' && standards && !isAdmin)
      return [{...entry('P3',config[2],config[3],['view','execute']),promotion_standard:standards.mode,promotion_live:!!standards.live},
        {...entry('P4','p4-rapido-review','常规促销',['view']),promotion_observation:true,promotion_standard:standards.mode,promotion_live:!!standards.live}];
    if(config[1]==='RAPIDO' && observation && !isAdmin)
      return [...apps,{...entry('P4','p4-rapido-review','常规促销',['view']),promotion_observation:true}];
    if(config[1]==='RAPIDO' && promotionPreview && !isAdmin) {
      return [entry('P3',config[2],config[3],['view','execute']),
        entry('P4','p4-rapido-review','常规促销',['view','execute'])]
        .map(app=>({...app,promotion_simulation:true}));
    }
    if(config[1]==='ANF') apps.push(entry('P1','p1-anf-hco-daily-report','ANF 每日报数',isAdmin?['view','dictionary.read']:['view','dictionary.read','execute','file.upload']));
    return apps;
  }
  if (brand === biore) return [entry('P4',reviewApp,'碧柔促销复查',['view','execute']),entry('P1','p1-biore-daily-report','碧柔日报',isAdmin?['view','dictionary.read']:['view','execute','dictionary.read'])];
  return brand === alternate ? [entry('P1','daily','品牌日报',['view'])] : [];
}
const page = items => ({ items, next_cursor: null });

function auditSnapshot() {
  const now = new Date();
  const date = dayFormat.format(now);
  const start = Date.parse(date + 'T00:00:00+08:00');
  const activeHour = Math.floor((now.getTime() - start) / 3_600_000);
  const totals = { audit_event_count: 5, audited_employee_count: 2, failed_audit_event_count: 1 };
  return {
    date, timezone: 'Asia/Shanghai', as_of: now.toISOString(),
    window_start: new Date(start).toISOString(), window_end: new Date(start + 86_400_000).toISOString(),
    coverage: { source: 'CORE_STORED_AUDIT', employee_scope: 'VERIFIED_BUSINESS_ACTORS', complete: true },
    totals,
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      audit_event_count: hour > activeHour ? null : hour === activeHour ? 5 : 0,
      audited_employee_count: hour > activeHour ? null : hour === activeHour ? 2 : 0,
      failed_audit_event_count: hour > activeHour ? null : hour === activeHour ? 1 : 0,
      start_at: new Date(start + hour * 3_600_000).toISOString(), is_partial: hour === activeHour,
    })),
  };
}

function metrics(reviewRows, dailyRows) {
  const now = new Date();
  const date = dayFormat.format(now);
  function source(module_id, sourceName, application_id, rows) {
    const scope = {brand_id:biore, application_id, source:sourceName};
    return {...scope, module_id, as_of:now.toISOString(), status:'AVAILABLE',
      created_task_count:rows.filter(row=>(row.created_at ? dayFormat.format(new Date(row.created_at)) : row.created_day)===date).length,
      queued_task_count:rows.filter(row=>(row.execution_state || row.state)?.toUpperCase()==='QUEUED').length,
      running_application_count:Number(rows.some(row=>(row.execution_state || row.state)?.toUpperCase()==='RUNNING')),
      coverage:{...scope,platform_wide:false,metrics:{created_task_count:'AVAILABLE',queued_task_count:'AVAILABLE',running_application_count:'AVAILABLE'}}};
  }
  const sources=[source('P4','ops-p4-review',reviewApp,reviewRows),source('P1','ops-p1-data','p1-biore-daily-report',dailyRows)];
  const coverage={platform_wide:false,metrics:sources[0].coverage.metrics};
  const totals=Object.fromEntries(Object.keys(coverage.metrics).map(key=>[key,sources[0][key]+sources[1][key]]));
  return { date, timezone:'Asia/Shanghai', sources, coverage, totals };
}

const basePort = Number(process.env.PORTAL_FIXTURE_BASE_PORT ?? 19687);
if (!Number.isInteger(basePort) || basePort < 1024 || basePort > 65534) throw new Error('预览端口无效。');
const timingSources=[];
const helpers = ['platform-tasks.mjs','feedback-preview.mjs','execution-timing.mjs','field-dictionary-preview.mjs','automation-api.mjs','automation-engine.mjs','plan-reminders.mjs','review-fixture.mjs','anf-preview.mjs','anf_preview_worker.py','asset-preview.mjs','asset-preview.py','config-preview.mjs','daily-preview.mjs','daily-synthetic.py','sample-inputs.mjs'];
const helperBytes = await Promise.all(helpers.map(name=>readFile(new URL(name,import.meta.url))));
const instance = standards ? 'standards:'+standards.mode : observation ? 'observation:'+process.env.WORKSTATION_RAPIDO_OBSERVATION_SHA256 :
  promotionPreview ? 'simulation' : 'standard';
const stamp = createHash('sha256').update(instance).update(Buffer.concat(helperBytes)).update(Buffer.concat([...dailyFiles.values()])).update(rolePage).update(await readFile(fileURLToPath(import.meta.url))).update(await readFile(resolve(dist,'index.html'))).update(dist).digest('hex');
const origin = port => 'http://127.0.0.1:' + port;
if (ensure) {
  async function probe(port) {
    try {
      const res = await fetch(origin(port) + '/__fixture/id', {redirect:'error', signal:AbortSignal.timeout(1500)});
      return (await res.text()) === stamp ? 'ready' : 'occupied';
    } catch (err) { return err.cause?.code === 'ECONNREFUSED' ? 'free' : 'occupied'; }
  }
  const states = () => Promise.all([probe(basePort),probe(basePort + 1)]);
  const initial = await states();
  if (initial.every(s => s === 'free')) {
    const child = spawn(process.execPath,[fileURLToPath(import.meta.url),dist],{detached:true,windowsHide:true,stdio:'ignore'});
    child.unref();
  } else if (!initial.every(s => s === 'ready')) throw new Error('验收端口已被其他程序或其他版本占用。');
  let ready = false;
  for (let i=0;i<40;i++) {
    if ((await states()).every(s=>s==='ready')) { ready = true; break; }
    await new Promise(done=>setTimeout(done,125));
  }
  if (!ready) throw new Error('预览启动失败，请检查本地端口。');
}
else {
  const reviews=[];
  const allTasks = () => reviews.flatMap(review=>review.snapshot());
  const daily = createDailyPreview({storePath:resolve(dist,'..','preview-daily.json')});
  const anf=createAnfPreview({storePath:resolve(dist,'..','preview-anf.json'),brandId:configBrands.find(row=>row[1]==='ANF')[0]});
  timingSources.push(anf.timingRows, daily.timingRows);
  const csrf = randomUUID();
  startRoleServer(basePort, false, reviews, allTasks, daily, csrf, anf);
  if(!privateReview)startRoleServer(basePort + 1, true, reviews, allTasks, daily, csrf, anf);
}

function feedbackApplications(brandId, isAdmin) {
  const brand = brands.find(b => b.brand_id === brandId && b.status === 'ACTIVE');
  if (!brand) return null;
  return applications(brandId, isAdmin).filter(a => a.active && a.actions.includes('view')).map(app => ({
    brand_id:brandId,brand_name:brand.name,application_id:app.application_id,application_name:app.name,
  }));
}

function startRoleServer(port, isAdmin, reviews, allTasks, daily, csrf, anf) {
  const local=privateReview?.(port);
  const grantFile=resolve(dist,'..','automation-'+port+'-grant.json');
  let denied=existsSync(grantFile) && JSON.parse(readFileSync(grantFile,'utf8')).denied!==false;
  let signedOut = false;
  let promotionSession = new Set();
  let authorizationRevision=1;
  function revokeSession(){
    promotionSession=new Set();
    authorizationRevision++;
  }
  const promotionAccess = brandId => ({
    signedOut, denied, isAdmin, session:promotionSession,
    apps:brands.some(b=>b.brand_id===brandId && b.status==='ACTIVE') ? applications(brandId,isAdmin) : [],
  });
  const owner=isAdmin?adminEmployee:employee;
  const review=reviewFixture({employee:owner,biore,reviewApp,storePath:resolve(dist,'..','preview-review-'+port+'.json'),
    hasGrant:(who,brand,app)=>who===owner && !denied && applications(brand,isAdmin).some(grant=>grant.application_id===app && grant.actions.includes('execute'))});
  reviews.push(review);
  const automation=createAutomationApi({storePath:resolve(dist,'..','automation-'+port+'-'+owner+'.json'),owner,isAdmin,sharedPath:resolve(dist,'..','automation-'+basePort+'-shared.json'),hasGrant:()=>!denied && applications('demo-anta',isAdmin).some(app=>app.actions.includes('asset.search'))});
  timingSources.push(()=>automation.timingRows().map(row=>({...row,brand:'demo-anta'})));
  createServer(async (req, res) => {
    const expectedHost = '127.0.0.1:' + port;
    if (req.headers.host !== expectedHost || (req.headers.origin && req.headers.origin !== origin(port)) || req.headers['sec-fetch-site'] === 'cross-site' && req.method !== 'GET') {
      res.writeHead(403); return res.end();
    }
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy', `default-src 'self'; frame-src ${origin(basePort)} ${origin(basePort+1)}; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self' 'unsafe-inline'; form-action 'self'; base-uri 'none'`);
    if (local && !local.guard(req,res)) return;
    if (local && await standards.live?.handleReader(req,res,origin(port))) return;
    if (req.url === '/__fixture/id') return res.end(stamp);
    if (req.url === '/__preview') {
      res.writeHead(200,{'Content-Type':mime['.html']});
      return res.end(rolePage.replaceAll('EMPLOYEE_ORIGIN',origin(basePort)).replaceAll('ADMIN_ORIGIN',origin(basePort+1)));
    }
    const url = new URL(req.url, 'http://localhost');
    const json = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/__fixture/role') {
      if (req.method === 'POST') {
        if(req.headers.origin!==origin(port))return json({detail:'无权修改本机验收身份。'},403);
        const next=url.searchParams.get('denied')==='yes';
        writeFileSync(grantFile+'.tmp',JSON.stringify({denied:next}),{flush:true});renameSync(grantFile+'.tmp',grantFile);
        denied=next;
        if (denied) revokeSession();
        signedOut = false;
      }
      return json({ denied, signedOut, isAdmin });
    }
    const id = isAdmin ? adminEmployee : employee;
    const brand = url.searchParams.get('brand_id');
    const path = url.pathname;
    res.setHeader('Set-Cookie','__Host-ops-core-csrf='+csrf+'; Path=/; Secure; SameSite=Strict');
    if (standards && await standards.handle(req,res,url,json,{
      getAccess:promotionAccess,csrf,origin:origin(port),
    })) return;
    if (observation && await observation(req,res,url,json,{
      getAccess:promotionAccess,csrf,origin:origin(port),
    })) return;
    if (promotionPreview && await promotionPreview.handle(req,res,url,json,{
      getAccess:promotionAccess,csrf,origin:origin(port),
    })) return;
    if (req.method==='POST' && (path.endsWith('/schedule') || path.startsWith('/api/core/v1/automation/my-review-schedules/') || path==='/api/workstation/automation' || path.startsWith('/p1/') || path.startsWith('/api/p3/') || path.startsWith('/workbench/p2/')) &&
        (req.headers.origin!==origin(port) || req.headers['x-csrf-token']!==csrf)) return json({error:'PERMISSION_DENIED'},403);
    if (await handleFeedback(req,url,json,{employee:id,isAdmin,denied,signedOut,csrf,origin:origin(port),feedbackApplications,store:resolve(dist,'..','feedback-'+basePort+'.json')})) return;
    if(path==='/api/workstation/automation')return automation(req,res,url,json,{signedOut,denied});
    if (await anf(req,res,url,json,{employee:id,canExecute:!isAdmin,denied,signedOut})) return;
    if (path === '/workbench/p2/api/vector/search') {
      if (signedOut || denied) return json({error:'PERMISSION_DENIED'},signedOut?401:403);
      if (req.method!=='POST' || url.searchParams.get('brand')!=='ANTA') return json({error:'INVALID_SCOPE'},403);
      const chunks=[];let size=0;
      for await (const chunk of req) {size+=chunk.length;if(size>4096)return json({error:'INPUT_TOO_LARGE'},413);chunks.push(chunk);}
      let input;
      try {input=JSON.parse(Buffer.concat(chunks));} catch {return json({error:'INVALID_INPUT'},400);}
      if(input?.exact_product!==true) return json({error:'INVALID_SEARCH'},422);
      try {return json(await searchPreviewAssets(input.query));}
      catch (error) {return json({error:'素材服务未返回结果'},error instanceof RangeError?422:503);}
    }
    if (path.startsWith('/api/p3/v1/')) {
      const allowed = configBrands.some(([id,,, ,route]) => path === '/api/p3/v1/brands/'+id+'/'+route);
      return handleConfigPreview(req,res,url,json,{denied:denied || !allowed,signedOut});
    }
    if (path.startsWith('/p1/')) {
      if (signedOut || denied) return json({detail:'请登录具有碧柔日报查看权限的账号。'}, signedOut ? 401 : 403);
      if (!path.startsWith(dailyPrefix)) return json({detail:'日报不存在。'}, 404);
      if (path.startsWith(dailyPrefix+'samples/') || path.startsWith(dailyPrefix+'api/')) {
        return daily(req,res,url,json,{employee:id,canExecute:!isAdmin,denied,signedOut});
      }
      if (req.method !== 'GET') return json({detail:'不支持此操作。'}, 405);
      const name = path.slice(dailyPrefix.length) || 'index.html';

      if (name==='sample-inputs.mjs') {
        res.writeHead(200,{'Content-Type':'text/javascript'});
        return res.end(await readFile(new URL('./sample-inputs.mjs',import.meta.url)));
      }
      const contents = dailyFiles.get(name);
      if (!contents) return json({detail:'资源不存在。'}, 404);
      res.writeHead(200, {'Content-Type': name.endsWith('.mjs') ? 'text/javascript' : mime[extname(name)]});
      if (name === 'index.html') {
        if (!isAdmin) return res.end(contents.toString().replace('<div class="form-body">',
          '<div class="form-body"><button id="load-samples" type="button">载入本机验收样表</button><script type="module" src="sample-inputs.mjs"></script>'));
        return res.end(contents.toString()
          .replace('<div class="form-body">', '<fieldset disabled style="border:0;margin:0;padding:0"><legend>本机预览仅开放日报查看。</legend><div class="form-body">')
          .replace('</form>', '</fieldset></form>'));
      }
      return res.end(contents);
    }
    if (path==='/__fixture/sample.xlsx' && !signedOut && !denied) return await review.handle(req,res,url,json);
    if (path.startsWith('/api/core/v1/') || path.startsWith('/api/p4/v2/')) {
      if (path === '/api/core/v1/auth/login' && req.method === 'GET') {
        signedOut = false; res.writeHead(303,{Location:'/'}); return res.end();
      }
      if (signedOut) return json({ error: { code: 'UNAUTHENTICATED' } }, 401);
      if (path === '/api/core/v1/auth/logout' && req.method === 'POST') {
        local?.close();
        standards?.live?.close?.();
        signedOut = true;
        revokeSession();
        return json({ logged_out: true, upstream_revoked: true });
      }
      if (path==='/api/core/v1/automation/my-review-schedules' || path.startsWith('/api/core/v1/automation/my-review-schedules/') || path.startsWith('/api/p4/v2/') || path.startsWith('/api/core/v1/service-task-bindings/') || path.startsWith('/api/core/v1/files/')) {
        if(denied)return json({error:{code:'PERMISSION_DENIED'}},403);
        return await review.handle(req,res,url,json);
      }
      if (req.method !== 'GET') return json({error:{code:'READ_ONLY_PREVIEW'}},405);
      if (path === '/api/core/v1/me') return json({ employee_id: id, name: isAdmin ? '合成超管' : '合成员工', is_superadmin: isAdmin && !denied, revision: 1, status: 'ACTIVE' });
      if (path === '/api/core/v1/admin/brands' && (!isAdmin || denied)) return json({error:{code:'PERMISSION_DENIED'}},403);
      if (path === '/api/core/v1/brands' || path === '/api/core/v1/admin/brands') return json(page(denied ? [] : brands));
      if(path==='/api/core/v1/me/platform-tasks'||path==='/api/core/v1/admin/platform-task-summary'){
        const summary=path.includes('/admin/');
        if(summary && (!isAdmin || denied))return json({error:{code:'PERMISSION_DENIED'}},403);
        const result=platformTasks(reviews.flatMap(r=>r.executions()),url.searchParams,summary,id,
          (brandId,appId)=>!denied && brands.some(b=>b.brand_id===brandId && b.status==='ACTIVE') &&
            (!appId || applications(brandId,isAdmin).some(a=>a.application_id===appId && a.active && a.actions.includes('view') &&
              (appId!==reviewApp || a.actions.includes('execute')))),brands);
        return json(result.body,result.status);
      }
      if (denied) return json({error:{code:'PERMISSION_DENIED'}},403);
      const dictionary=/^\/api\/core\/v1\/brands\/([^/]+)\/field-dictionary$/.exec(path);
      if(dictionary){
        const brandId=dictionary[1],applicationId=url.searchParams.get('application_id');
        const authorized=applications(brandId,isAdmin).some(app=>app.application_id===applicationId && app.actions.includes('dictionary.read'));
        const result=fieldDictionaryPreview({brandId,applicationId,report:url.searchParams.get('report'),catalogVersion:url.searchParams.get('catalog_version'),authorized});
        return json(result.body,result.status);
      }
      if (path === '/api/core/v1/applications') return json(page(applications(brand,isAdmin)));
      if (path === '/api/core/v1/me/permissions') return json({ employee_id:id,brand_id:brand,authorization_revision:authorizationRevision,
        permissions:applications(brand,isAdmin).flatMap(app=>app.actions.map(action=>({module_id:app.module_id,application_id:app.application_id,action}))) });
      if (path.endsWith('/brand-memberships')) return json({employee_id:id,brand_id:brand,configured:true,active:true,brand_epoch:1,current_brand_access_epoch:1,effective:true,revision:1});
      if(path==='/api/core/v1/admin/execution-timing'){
        if(!isAdmin || denied)return json({error:{code:'PERMISSION_DENIED'}},403);
        const rows=[...timingSources.flatMap(read=>read()),...allTasks().map(row=>({...row,brand:row.brand_id}))];
        const stats=executionTiming(url.searchParams,rows);
        return stats?json(stats):json({error:{code:'VALIDATION_ERROR'}},422);
      }
      if (path.startsWith('/api/core/v1/statistics/') || path === '/api/core/v1/audit-events') {
        if (!isAdmin || denied) return json({ error: { code: 'PERMISSION_DENIED' } }, 403);
        if (path.endsWith('/statistics/task-summary')) return json(metrics(allTasks(),daily.snapshot()));
        if (path.endsWith('/statistics/audit-summary')) return json(auditSnapshot());
        if (path.endsWith('/audit-events')) return json(page([{
          event_id: 'fixture-audit-01', occurred_at: new Date().toISOString(), actor_id: employee,
          brand_id: biore, application_id: reviewApp, action: 'fixture.review.read', status: 'FAILED', receipt_id: 'fixture-receipt-01',
        }]));
      }
      return json({error:{code:'PREVIEW_NOT_CONFIGURED'}},404);
    }
    if (url.pathname === '/__fixture/viewport') {
      const width = url.searchParams.get('width') === '390' ? 390 : 1440;
      const target = isAdmin ? '/admin/cockpit' : '/workspace';
      res.writeHead(200, { 'Content-Type': mime['.html'] });
      return res.end('<!doctype html><meta charset="utf-8"><title>隔离布局验收</title><style>html,body{margin:0;overflow:hidden;background:#e2e5ea}iframe{display:block;border:0;transform-origin:0 0}</style><iframe title="门户" width="' + width + '" src="' + target + '"></iframe><script>const frame=document.querySelector("iframe");function fit(){const zoom=Math.min(1,innerWidth/frame.width);frame.style.transform="scale("+zoom+")";frame.style.height=(innerHeight/zoom)+"px"}addEventListener("resize",fit);fit()</script>');
    }
    const relative = path.startsWith('/assets/') ? path.slice(1) : 'index.html';
    if (!/^assets\/[A-Za-z0-9_.-]+$|^index\.html$/.test(relative)) {
      res.writeHead(404);
      return res.end();
    }
    try {
      const data = await readFile(resolve(dist, relative));
      res.writeHead(200, { 'Content-Type': mime[extname(relative)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  }).listen(port, '127.0.0.1', () => {
    console.log('Synthetic fixture on http://127.0.0.1:' + port);
    if (local) process.send({...local.ready(),reader:standards.live?.key});
  });
}
