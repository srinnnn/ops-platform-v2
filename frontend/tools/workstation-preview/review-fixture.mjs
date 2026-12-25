import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash,randomUUID } from 'node:crypto';

const digest = data => createHash('sha256').update(data).digest('hex');
// Small, uncompressed ZIP containers keep this offline fixture dependency-free.
function zip(files) {
  const parts=[], directory=[];
  let offset=0;
  for (const [path,text] of Object.entries(files)) {
    const name=Buffer.from(path), data=Buffer.from(text);
    let crc=-1;
    for (const byte of data) {crc^=byte; for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE((~crc)>>>0,14);
    local.writeUInt32LE(data.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);
    parts.push(local,name,data);
    const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);
    local.copy(central,6,4,28);central.writeUInt32LE(offset,42);directory.push(central,name);
    offset+=local.length+name.length+data.length;
  }
  const central=Buffer.concat(directory),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length/2,8);end.writeUInt16LE(directory.length/2,10);
  end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...parts,central,end]);
}
const ns='http://schemas.openxmlformats.org/';
const rels=(type,to)=>'<Relationships xmlns="'+ns+'package/2006/relationships"><Relationship Id="rId1" Type="'+ns+'officeDocument/2006/relationships/'+type+'" Target="'+to+'"/></Relationships>';
const sample=zip({
  '[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
  '_rels/.rels':rels('officeDocument','xl/workbook.xml'),
  'xl/workbook.xml':'<workbook xmlns="'+ns+'spreadsheetml/2006/main" xmlns:r="'+ns+'officeDocument/2006/relationships"><sheets><sheet name="商品" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':rels('worksheet','worksheets/sheet1.xml'),
  'xl/worksheets/sheet1.xml':'<worksheet xmlns="'+ns+'spreadsheetml/2006/main"><sheetData>'+[['商品ID','商品名称','活动价','到手价'],['DEMO-1','合成样品','10','10']].map((row,i)=>'<row r="'+(i+1)+'">'+row.map((v,j)=>'<c r="'+String.fromCharCode(65+j)+(i+1)+'" t="inlineStr"><is><t>'+v+'</t></is></c>').join('')+'</row>').join('')+'</sheetData></worksheet>'
});
const standard={standard_id:'demo-standard',version:'1',sha256:digest('demo-standard'),name:'合成复查标准',available:true};
const columns={item_id:'A',label:'B',activity_price:'C',target_price:'D'};
const option={id:'demo-sheet',sheet:'商品',start_row:2,end_row:2,item_rows:1,columns,period:{start:'2026-12-01T00:00',end:'2026-12-31T23:59'}};
export function reviewFixture({employee,reviewBrand,reviewApp,storePath,hasGrant=()=>false,now=Date.now}) {
  const unrelated=[];
  const tasks=new Map(),keys=new Map(),grants=new Map();
  if (storePath) {
    try {
      for (const record of JSON.parse(readFileSync(storePath, 'utf8'))) {
        const {row} = record;
        if (row.employee_id !== employee || row.brand_id !== reviewBrand || row.application_id !== reviewApp) {
          unrelated.push(record);
          continue;
        }
        tasks.set(row.task_id, record);
        keys.set(record.row.idempotency_key, record.row.task_id);
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  function save() {
    if (!storePath) return;
    writeFileSync(storePath + '.tmp', JSON.stringify([...tasks.values(), ...unrelated]));
    renameSync(storePath + '.tmp', storePath);
  }
  const schedulesPath='/api/core/v1/automation/my-review-schedules';
  const authorized=()=>hasGrant(employee,reviewBrand,reviewApp)===true;
  function dispatch(rec) {
    if(!rec.bound || rec.row.execution_state!=='PREPARED' || !rec.row.input_manifest_ref || rec.dispatched)return false;
    rec.dispatched=now();rec.row.execution_state='WAITING_LOGIN';return true;
  }
  function tick() {
    for(const rec of tasks.values()){
      const plan=rec.schedule;
      if(!plan || plan.status!=='SCHEDULED' || Date.parse(plan.due_at)>now())continue;
      if(authorized() && rec.row.brand_id===reviewBrand && rec.row.application_id===reviewApp && rec.row.employee_id===employee && rec.row.input_manifest_ref===rec.scheduledManifest && dispatch(rec)){
        plan.execution_id=rec.row.task_id;plan.status='DISPATCHED';
      }else plan.status='BLOCKED';
      save();
    }
  }
  const timer=setInterval(tick,250);timer.unref();
  function currentRow(rec) {
    const row = rec.row;
    if(rec.dispatched){
      const elapsed=now()-rec.dispatched;
      row.execution_state=elapsed<8000?'WAITING_LOGIN':elapsed<13000?'RUNNING':'COMPLETED';
      row.progress={merchant:row.execution_state,oms:row.execution_state};
      if(row.execution_state==='COMPLETED')Object.assign(row,{review_outcome:'PASS',archive_state:'ARCHIVED',result_file_id:'result-'+row.task_id,original_file_id:row.source.file_id,findings:[{item_id:'DEMO-1',expected:10,actual:10,status:'PASS',reason:'合成验收，两侧金额一致'}]});
    }
    return row;
  }
  function snapshot() { return [...tasks.values()].map(currentRow); }
  function executions() {
    return [...tasks.values()].filter(rec=>rec.dispatched).map(rec=>{
      const row=currentRow(rec);
      return {
        module_id:'P4',execution_id:row.task_id,task_id:row.task_id,employee_id:row.employee_id,
        brand_id:row.brand_id,application_id:row.application_id,
        created_at:new Date(rec.dispatched).toISOString(),
        state:row.execution_state==='COMPLETED'?'EXECUTION_COMPLETED':row.execution_state==='RUNNING'?'RUNNING':'QUEUED',
      };
    });
  }
  async function handle(req,res,url,json) {
    const path=url.pathname,verb=req.method, scoped=url.searchParams.get('brand_id')===reviewBrand && url.searchParams.get('application_id')===reviewApp;
    if (verb !== 'GET') res.once('finish', save);
    const fail=(status,detail)=>json({detail,outcome:'NOT_APPLIED'},status);
    const send=(bytes,type,name)=>{res.writeHead(200,{'Content-Type':type,'Content-Disposition':'attachment; filename="'+name+'"'});res.end(bytes);};
    if(path==='/__fixture/sample.xlsx')return send(sample,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','review-sample.xlsx');
    let bytes=Buffer.alloc(0),body={};
    if(verb!=='GET') {
      const parts=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>100_000)return fail(413,'仅使用验收样表');parts.push(chunk);}
      bytes=Buffer.concat(parts);
      if(bytes.length&&!path.endsWith('/original')){try{body=JSON.parse(bytes.toString());}catch{return fail(400,'无效输入');}}
    }
    if(path===schedulesPath && verb==='GET'){
      return json({items:[...tasks.values()].filter(r=>r.row.employee_id===employee && r.schedule).map(r=>r.schedule)});
    }
    if(path.startsWith(schedulesPath+'/') && verb==='POST'){
      const suffix=path.slice(schedulesPath.length+1).split('/');
      if(suffix.length!==2 || suffix[1]!=='cancellations')return fail(404,'未找到执行计划');
      const rec=[...tasks.values()].find(r=>r.row.employee_id===employee && r.schedule?.schedule_id===suffix[0]);
      if(!rec)return fail(404,'未找到执行计划');
      if(rec.schedule.status==='CANCELLED')return json(rec.schedule);
      if(rec.schedule.status!=='SCHEDULED')return fail(409,'计划已处理');
      rec.schedule.status='CANCELLED';save();return json(rec.schedule);
    }
    if(path.endsWith('/standards')&&verb==='GET'&&scoped)return json({items:[standard]});
    if(path.endsWith('/device')&&verb==='GET'&&scoped)return json({state:'READY',message:'合成验收设备在线'});
    if(path==='/api/p4/v2/tasks'&&verb==='GET'&&scoped){
      const key=url.searchParams.get('idempotency_key');
      return json({items:[...tasks.values()].reverse().map(currentRow).filter(r=>!key||r.idempotency_key===key),next_cursor:null});
    }
    if(path==='/api/p4/v2/tasks/drafts'&&verb==='POST'){
      if(body.sha256!==digest(sample)||body.size!==sample.length)return fail(422,'请使用验收入口提供的合成样表');
      const key=req.headers['idempotency-key'];if(!key)return fail(400,'缺少创建标识');
      if(keys.has(key))return json(tasks.get(keys.get(key)).row);
      const id='demo-'+randomUUID(),row={created_at:new Date().toISOString(),task_id:id,employee_id:employee,brand_id:reviewBrand,application_id:reviewApp,idempotency_key:key,execution_state:'AWAITING_UPLOAD',source:{name:body.filename,size:sample.length,sha256:digest(sample)},archive_state:'PENDING',original_file_id:null,result_file_id:null};
      keys.set(key,id);tasks.set(id,{row});return json(row);
    }
    const file=path.match(/^\/api\/core\/v1\/files\/([\w-]+)\/(access-authorizations|content)$/);
    if(file){
      const record=[...tasks.values()].map(currentRow).find(x=>x.archive_state==='ARCHIVED'&&[x.original_file_id,x.result_file_id].includes(file[1]));
      if(!record)return fail(404,'归档文件不存在');
      if(file[2]==='access-authorizations'&&verb==='POST'&&body.brand_id===reviewBrand){
        const grant=randomUUID(), expiresAt=Date.now()+60_000;grants.set(grant,{fileId:file[1],expiresAt});return json({file_id:file[1],authorization_id:grant,expires_at:new Date(expiresAt).toISOString()});
      }
      const authorization=grants.get(url.searchParams.get('authorization_id'));
      if(file[2]==='content'&&verb==='GET'&&url.searchParams.get('brand_id')===reviewBrand&&authorization?.fileId===file[1]&&authorization.expiresAt>Date.now()){
        const original=file[1]===record.original_file_id;
        return send(original?sample:zip({'result.json':JSON.stringify(record)}),'application/octet-stream',original?'original.xlsx':'result.zip');
      }
      return fail(403,'无文件授权');
    }
    const match=path.match(/^\/api\/p4\/v2\/tasks\/([\w-]+)(?:\/([\w-]+))?$/);
    const bind=path.match(/^\/api\/core\/v1\/service-task-bindings\/([\w-]+)$/);
    const rec=tasks.get(match?.[1]??bind?.[1]);if(!rec||rec.row.employee_id!==employee)return fail(404,'未找到合成任务');
    const row=rec.row,action=match?.[2];
    if(bind && verb==='PUT' && body.brand_id===reviewBrand&&body.application_id===reviewApp){
      rec.bound=true;return json({binding_id:'bind-'+row.task_id,revision:1,expires_at:new Date(Date.now()+600000).toISOString()});
    }
    if(!action&&verb==='GET'&&scoped){
      return json(currentRow(rec));
    }
    if(action==='intent'&&verb==='POST')return json({task_id:row.task_id});
    if(action==='original'&&verb==='PUT'&&rec.bound&&row.execution_state==='AWAITING_UPLOAD'&&bytes.equals(sample)){
      Object.assign(row.source,{file_id:'original-'+row.task_id,sheets:['商品'],options:[option],recommended_id:option.id});
      row.execution_state='AWAITING_CONFIRMATION';return json(row);
    }
    if(action==='preview'&&verb==='POST'&&row.execution_state==='AWAITING_CONFIRMATION'){
      rec.manifest='input-'+digest(JSON.stringify(body)).slice(0,24);
      return json({input_manifest_ref:rec.manifest,standard,entries:[{item_id:'DEMO-1',label:'合成样品',activity_price:10,target_price:10}],gift_rules:[],warnings:[]});
    }
    if(action==='confirmation'&&verb==='PUT'&&row.execution_state==='AWAITING_CONFIRMATION'&&rec.manifest&&body.input_manifest_ref===rec.manifest){
      row.input_manifest_ref=rec.manifest;row.execution_state='PREPARED';return json(row);
    }
    if(action==='schedule' && verb==='POST'){
      if(!authorized() || row.employee_id!==employee)return fail(403,'复查授权已失效');
      if(typeof body.due_at!=='string' || !/(Z|[+-]\d\d:\d\d)$/.test(body.due_at) || !Number.isFinite(Date.parse(body.due_at)))return fail(422,'请核对执行时间');
      const due=new Date(body.due_at).toISOString();
      if(rec.schedule && rec.schedule.status!=='CANCELLED'){
        if(rec.schedule.due_at===due)return json(rec.schedule);
        return fail(409,'原任务已有执行计划');
      }
      if(Date.parse(due)<=now())return fail(422,'请选择将来的执行时间');
      if(!rec.bound || row.execution_state!=='PREPARED' || !row.input_manifest_ref || rec.dispatched)return fail(409,'请先确认复查输入');
      rec.scheduledManifest=row.input_manifest_ref;
      rec.schedule={schedule_id:randomUUID(),task_id:row.task_id,brand_id:reviewBrand,application_id:reviewApp,due_at:due,status:'SCHEDULED',execution_id:null};
      save();return json(rec.schedule,201);
    }
    if(action==='dispatch'&&verb==='POST'&&rec.schedule?.status!=='SCHEDULED'&&dispatch(rec)){
      return json({task_id:row.task_id});
    }
    return fail(409,'当前阶段不支持该操作');
  };
  return { handle, snapshot,executions,close:()=>clearInterval(timer) };
}
