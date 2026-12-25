import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

const [dist, candidateFile, port = '29474'] = process.argv.slice(2);
if (!dist || !candidateFile) throw new Error('Usage: node portal-preview.mjs <dist> <Core candidate JSON> [port]');
const root = resolve(dist);
const candidates = JSON.parse(readFileSync(candidateFile, 'utf8'));
if (candidates.data_kind !== 'CANDIDATE_ONLY' || !Array.isArray(candidates.brands)) throw new Error('Expected Core brand candidates');
const brands = candidates.brands.map(row => ({
  ...row, brand_id: createHash('sha256').update(row.display_name).digest('hex'),
  name: row.display_name, status: 'ACTIVE', revision: 1, access_epoch: 1,
}));
const employee = {employee_id:'preview',name:'本地演示 · 管理员',is_superadmin:true,status:'ACTIVE',revision:1};
const app = {application_id:'daily',module_id:'P1',name:'日报',actions:['view'],active:true,revision:1};
const page = (items, next_cursor = null) => ({items,next_cursor});
const norm = value => (value ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
const aliasOwners = new Map();
for (const brand of brands) {
  for (const key of new Set(brand.aliases.map(norm))) {
    aliasOwners.set(key, (aliasOwners.get(key) ?? 0) + 1);
  }
}
const sharedAlias = alias => aliasOwners.get(norm(alias)) > 1;

function matchingBrands(query) {
  const q = norm(query);
  return !q ? brands : brands.filter(brand => sharedAlias(q) ?
    brand.aliases.some(alias => norm(alias) === q) :
    [brand.name,brand.official_name,...brand.aliases.filter(alias => !sharedAlias(alias))].some(value => norm(value).includes(q)));
}

const date = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const start = Date.parse(date+'T00:00:00+08:00');
const ts = hour => new Date(start+hour*3600000).toISOString();
const hours = Math.min(24, Math.max(4, Math.floor((Date.now()-start)/3600000)+1));
const events = Array.from({length: hours}, (_, hour)=>Array.from({length:3+hour%6}, (_, i)=>({
  occurred_at:ts(hour+(i+1)/60), actor_id:employee.employee_id,
  brand_id:brands[(hour+i)%brands.length].brand_id, application_id:app.application_id,
  action:'示例操作',status:(hour+i)%7 === 0 ? 'failed' : 'success',
}))).flat().reverse();
const counts = rows => ({audit_event_count:rows.length,failed_audit_event_count:rows.filter(row=>row.status==='failed').length,
  audited_employee_count:new Set(rows.map(row=>row.actor_id)).size});
function filtered(q, rows) {
  return rows.filter(row => [['brand_id','brand_id'],['actor_id','actor_id'],['application_id','application_id'],['status','status']]
    .every(([parameter, key])=>!q.get(parameter) || row[key]===q.get(parameter)));
}
const notices = ['UNKNOWN','COMMITTED'].map((state,i)=>({
  operation_id:'10000000-0000-0000-0000-00000000000'+i,
  operation_type:'preview',state,acknowledgement_state:i?'ACKNOWLEDGED':'UNACKNOWLEDGED',
  acknowledgement_mode:i?'OUTCOME_ACKNOWLEDGED':null,available_acknowledgement_mode:null,
  acknowledgement_reason:i?'演示记录':null,acknowledged_at:i?ts(2):null,acknowledged_by:i?employee.employee_id:null,
  created_at:ts(1+i),updated_at:ts(1+i),
}));

function api(route, q) {
  const bid = q.get('brand_id');
  if (route === '/me') return employee;
  if (route === '/brands' || route === '/admin/brands') {
    const matching = matchingBrands(q.get('q'));
    const offset = Number(q.get('cursor')) || 0;
    const size = Number(q.get('limit')) || 20;
    return page(matching.slice(offset,offset+size),offset+size < matching.length ? String(offset+size) : null);
  }
  if (route === '/employees') return page([employee]);
  if (route === '/applications') return page([app]);
  if (route === '/me/permissions') return {brand_id:bid,employee_id:employee.employee_id,authorization_revision:1,
    permissions:bid===brands[0].brand_id?[{module_id:'P1',application_id:'daily',action:'view'}]:[]};
  if (route.endsWith('/brand-memberships')) {
    const effective=bid===brands[0].brand_id;
    return {employee_id:employee.employee_id,brand_id:bid,configured:effective,active:effective?true:null,
      brand_epoch:effective?1:null,current_brand_access_epoch:1,effective,revision:effective?1:null};
  }
  if (route === '/operations') return page(q.get('view') === 'recent' ? notices.slice(1) : notices.slice(0,1));
  if (route === '/statistics/audit-summary') {
    const requested=q.get('date') || date;
    const midnight=Date.parse(requested+'T00:00:00+08:00');
    const iso=hour=>new Date(midnight+hour*3600000).toISOString();
    const matched=requested===date ? filtered(q,events) : [];
    return {date:requested,timezone:'Asia/Shanghai',window_start:iso(0),window_end:iso(24),as_of:ts(hours-1),
      coverage:{source:'CORE_STORED_AUDIT',employee_scope:'VERIFIED_BUSINESS_ACTORS',complete:true},totals:counts(matched),
      hourly:Array.from({length:24},(_,hour)=>({
        ...(requested===date && hour>=hours ? {audit_event_count:null,failed_audit_event_count:null,audited_employee_count:null} :
          counts(matched.filter(row=>row.occurred_at>=iso(hour) && row.occurred_at<iso(hour+1)))),
        start_at:iso(hour),is_partial:requested===date && hour===hours-1,
      }))};
  }
  if (route === '/audit-events') {
    const from=Date.parse(q.get('occurred_from')),to=Date.parse(q.get('occurred_to'));
    const result=filtered(q,events).filter(row=>Date.parse(row.occurred_at)>=from && Date.parse(row.occurred_at)<to);
    const offset=Number(q.get('cursor'))||0, limit=Number(q.get('limit'))||50;
    return page(result.slice(offset,offset+limit),offset+limit<result.length?String(offset+limit):null);
  }
  return page([]);
}
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.woff2':'font/woff2'};
createServer((request,response)=>{
  const url=new URL(request.url,'http://127.0.0.1');
  if(request.method!=='GET'){response.writeHead(405).end();return;}
  if(url.pathname.startsWith('/api/core/v1/')){
    response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
    response.end(JSON.stringify(api(url.pathname.slice('/api/core/v1'.length),url.searchParams)));
    return;
  }
  const file=resolve(root,'.'+(url.pathname.startsWith('/assets/') ? url.pathname : '/index.html'));
  if(!file.startsWith(root+sep) || !statSync(file,{throwIfNoEntry:false})?.isFile()){response.writeHead(404).end();return;}
  response.writeHead(200,{'content-type':types[extname(file)] || 'application/octet-stream','cache-control':'no-store'});
  response.end(readFileSync(file));
}).listen(Number(port),'127.0.0.1',()=>console.log('SYNTHETIC ONLY '+brands.length+' brands http://127.0.0.1:'+port));
