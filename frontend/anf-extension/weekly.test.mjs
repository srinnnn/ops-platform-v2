import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = name=>readFileSync(new URL('./extension/'+name+'.js',import.meta.url),'utf8');
const desk='https://rscsiyu-sit.baozun.com', store='https://youshu.tencent.com';
const project='ToryBurch线上精品店';
const start='2023-12-31',end='2024-01-06';
const job={task_id:'tb-week-'+'1'.repeat(32),brand_id:'tb',employee_id:'demo',kind:'uv',start,end,project};
const day=i=>new Date(Date.parse(start)+i%7*86400000).toISOString().slice(0,10);
const origin=store+'/dc/auto/report/page?rId=916&app_id=9&ka_id=one';
const frame='https://bi.zhls.qq.com/#/iframeview/3604/144339?token=fixture-only';

// Three isolated content scripts and a service worker. No DOM, click or navigation API.
async function capture(opts={}) {
  const requests=[], pageReads=[], replies=[];
  const task={...job,...opts.job};
  let access=0,checks=0;
  const auth={...task,slot:task.kind,...opts.auth};
  const run=(name,extra,tabs={},sendMessage)=>{
    let handle;
    const chrome={runtime:{id:'own',sendMessage,onMessage:{addListener(fn){handle=fn}}},tabs};
    runInNewContext(source(name),{chrome,crypto,URL,URLSearchParams,AbortSignal,...extra});
    return (m,s={})=>new Promise(done=>{
      if(!handle(m,{id:'own',...s},done))done(null);
    });
  };
  const fetch=async (path,o)=>{
    requests.push([path,o.mode,o.credentials,o.redirect]);
    if(path.startsWith('/p1/')){
      access++;
      return Response.json(auth,{status:opts.denyAt===access?403:opts.already?409:200});
    }
    if(path==='/dc/api/getUserInfo'){
      const name=opts.switchAt===++checks?'其他店铺':project;
      return Response.json({code:0,data:{kaId:'one',kaNmae:name,ka_id_list:[{ka_id:'one',ka_name:name}]}});
    }
    if(path!=='/server/api/widget/get_data')throw Error();
    const query=JSON.parse(o.body),{page,size}=query.paging;
    pageReads.push(query);
    if(opts.login)return Response.json({},{status:401});
    if(opts.changeFrame)location.href+='#changed';
    const paid=task.kind==='paid',first=paid?128835776:128836323;
    const fields=Array.from({length:paid?25:24},(_,i)=>({
      widget_field_id:first+i,widget_id:query.widget_id,widget_field_name:'列'+i}));
    const n=opts.pages?.[page-1]??(page===1?7:0);
    const items=Array.from({length:n},(_,i)=>{
      const index=opts.duplicate?0:(page-1)*size+i;
      const values=[opts.outside?'2024-01-07':day(index),'渠道','1267','001',String(index)];
      return Object.fromEntries(fields.map((f,j)=>['w_f_c_'+f.widget_field_id,values[j]??0]));
    });
    if(opts.badField)fields[0].widget_field_id++;
    return Response.json({status_code:0,data:{items,fields,paging:{page,size,total:size}}});
  };
  const top={length:opts.frames??1};top.top=top;
  const location={href:frame,hash:new URL(frame).hash,origin:new URL(frame).origin,ancestorOrigins:[store]};
  const parent=run('weekly-store',{window:top,location:{href:origin},fetch,performance:{getEntriesByType:type=>
    type==='navigation'?[{name:opts.stale?origin+'x':origin}]:[
      {name:store+'/dc/api/xiaoma/getReport',responseEnd:20},
      {name:frame,initiatorType:'iframe',startTime:opts.before?10:22},
    ]}});
  const embedded=run('weekly-source',{window:{parent:top,top},location,fetch});
  const worker=run('background',{},{
    onRemoved:{addListener(){}}, query:async()=>[{id:7}],
    sendMessage:async(id,m,opt)=>opt?.frameId===0?parent(m):embedded(m),
  });
  let listener;
  const page={postMessage:(m,d)=>{assert.equal(d,desk);replies.push(m)},addEventListener:(k,f)=>{listener=f}};
  page.top=page;
  run('weekly-desk',{window:page,location:{origin:desk},fetch},{},m=>
    worker(m,{origin:desk,url:desk+'/workspace/create',tab:{id:4},frameId:0,...opts.sender}));
  await listener({source:page,origin:opts.origin??desk,data:{type:'TB_WEEKLY_READ',id:crypto.randomUUID(),job:task}});
  for(const [path,mode,credentials,redirect] of requests){
    assert.ok(['/p1/tb/p1-tb-channel-weekly/api/weekly/'+job.task_id+'/collect/'+task.kind,
      '/dc/api/getUserInfo','/server/api/widget/get_data'].includes(path));
    assert.deepEqual([mode,credentials,redirect],['same-origin','same-origin','error']);
  }
  assert.ok(!JSON.stringify(replies).includes('fixture-only'));
  return {result:replies.at(-1)?.result,access,checks,pageReads};
}

for (const kind of ['uv','paid']) test(kind+' is read only inside the matched report and one closed week',async()=>{
  const {result,access,checks,pageReads}=await capture({job:{kind},pages:[2000,7,0]});
  assert.equal(result.status,'OK');
  assert.equal(access,2);
  assert.equal(checks,2);
  assert.equal(result.capture.terminal_page,3);
  assert.equal(result.capture.page_size,2000);
  assert.equal(result.capture.total,2007);
  assert.equal(result.capture.pages[0].rows[0][2],kind==='uv'?1267:'1267');
  assert.equal(result.capture.pages[0].rows[0][3],'001');
  assert.deepEqual(pageReads.map(q=>q.paging.page),[1,2,3]);
  for (const q of pageReads){
    assert.equal(q.widget_id,kind==='uv'?35605880:35605737);
    assert.deepEqual(q.where_direct,[{type:'BETWEEN',field_id:kind==='uv'?110307944:110307504,
      expr_rule:'DATE',value:JSON.stringify([start,end])}]);
  }
});

for(const [label,opts,status,reads] of [
  ['another origin',{origin:'https://example.invalid'},undefined,0],
  ['denied before reading',{denyAt:1},'DENIED',0],
  ['other employee',{auth:{employee_id:'other'}},'DENIED',0],
  ['other week',{auth:{start:'2023-12-24'}},'DENIED',0],
  ['already archived',{already:true},'RECHECK',0],
  ['denied before delivery',{denyAt:2},'DENIED',2],
  ['untrusted frame',{sender:{frameId:4}},'UNAVAILABLE',0],
  ['two weeks',{job:{end:'2024-01-13'}},'UNAVAILABLE',0],
  ['other project',{job:{project:'其他店铺'}},'UNAVAILABLE',0],
  ['other store',{switchAt:1},'STORE',0],
  ['switch before delivery',{switchAt:2},'STORE',2],
  ['stale store navigation',{stale:true},'REOPEN',0],
  ['multiple frames',{frames:2},'REOPEN',0],
  ['frame loaded before the report',{before:true},'REOPEN',0],
  ['frame changed while reading',{changeFrame:true},'STORE',1],
  ['login expired',{login:true},'LOGIN',1],
  ['rows after short page',{pages:[7,2]},'INCOMPLETE',2],
  ['wrong widget column',{badField:true},'SCHEMA',1],
  ['duplicate rows',{duplicate:true},'INCOMPLETE',1],
  ['rows outside week',{outside:true},'INCOMPLETE',1],
  ['empty source',{pages:[0]},'EMPTY',1],
])test(label,async()=>{
  const {result,pageReads}=await capture(opts);
  assert.equal(result?.status,status);
  assert.equal(result?.capture,undefined);
  assert.equal(pageReads.length,reads);
});
