vi.mock('../api/anfPreflight',()=>({verifyActivity:vi.fn(async()=>{})}));
import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {anfCanonical,describeAnfFile,type AnfScope} from '../api/anfReview';
import {prepareAnfTaskMetadata,readAnfTaskMetadata} from '../api/anfReviewMetadata';
import {findAnfSubmissionForTask,getPendingAnfSubmission,type AnfSubmission} from '../api/anfReviewSubmission';
import AnfReviewPreparation from './AnfReviewPreparation';

vi.mock('./AnfBrowserComparison',()=>({checkBrowserPlugin:vi.fn(async()=>true)}));
const scopes=[
  {brand:'ANF',brand_id:'e4df136a99874a164cf5910e8f8921c9',shop_id:'ANF0S01'},
  {brand:'HCO',brand_id:'ac21743329a6a4f80f7be4438c19c5ef',shop_id:'HCO0S01'},
];
function workbook(content:string,name='plan.xlsx') {
  return new File([content],name);
}
beforeEach(()=>{
  vi.stubGlobal('crypto',webcrypto);
  // jsdom 的 File 缺少 arrayBuffer，改名生成的副本也必须按实际字节核对。
  vi.stubGlobal('File',class extends File {
    arrayBuffer():Promise<ArrayBuffer> {
      return new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result as ArrayBuffer);
        reader.onerror=()=>reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    }
  });
  vi.stubGlobal('navigator',{locks:{request:async (_:string,_options:unknown,callback:(lock:object)=>unknown)=>callback({})}});
  vi.spyOn(document,'cookie','get').mockReturnValue('__Host-ops-core-csrf=synthetic');
});
afterEach(()=>{
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sheet=(name:string)=>({name,valid:true,fields:{brand:0,code:1},has_price_flag:false,price_flag_options:[],
  estimated_rows:2,error:null,headers:[{index:0,label:'Brand',letter:'A'},{index:1,label:'KIC',letter:'B'}]});
const reply=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status});
const preparePath='/api/p4/v1/anf/workbook-preparations',previewPath='/api/p4/v1/anf/workbook-previews';
const freezePath=preparePath+'/new-task/freeze';

async function setup({brand,brand_id,shop_id}:typeof scopes[number],dispatch?:'QUEUED'|'EXPIRED') {
  const scope:AnfScope={employee_id:'fixture-owner',brand_id,application_id:'p4-anf-hco-review',shop_id};
  const {employee_id,application_id}=scope;
  const responseScope={brand,brand_id,application_id,shop_id};
  const file=await describeAnfFile(workbook('old'));
  const key=crypto.randomUUID(),task_id='old-task';
  const preparation={key,task_id,employee_id,original_state:'VERIFIED' as const};
  const journal:AnfSubmission={version:1,scope,file,key,task_id,phase:'FREEZE_PENDING',execution_device:'browser',
    preparation:{...preparation,preview_sha256:'a'.repeat(64)},attempted:{create:true,upload:false,dispatch:false},
    body:{brand_id,application_id,shop_id,tool:'anf',operation:'activity_review',standard_sha256:file.sha256,
      parameters:{activity_id:'P123',sheets:['old'],filters:[],product_source:'DATA_QUERY'}}};
  if(dispatch) {
    journal.phase='COMPLETE';
    journal.execution_id='old-run';
    journal.task_revision=3;
    journal.attempted={create:true,upload:true,dispatch:true};
  }
  const storageKey='ops-anf-review:'+JSON.stringify([employee_id,brand_id,application_id,shop_id]);
  localStorage.setItem(storageKey,JSON.stringify(journal));
  localStorage.setItem('ops-anf-workbook:'+anfCanonical(scope),JSON.stringify({scope,file,key,preparation,attempted:true}));
  const settings=await prepareAnfTaskMetadata(scope,key,'旧任务',{enabled:true,kind:'person',recipient_id:crypto.randomUUID()});

  const inspection={scope:responseScope,preparation,file_name:file.name,file_size:file.size,standard_sha256:file.sha256,sheets:[sheet('old')]};
  const completed={...scope,...journal.body,brand,task_id,execution_id:'old-run',state:'COMPLETED',revision:3,pilot:1,
    execution_contract:'af-hco-review-v1',execution_device:'browser',file_archive:{state:'PENDING',output:{state:'NOT_STAGED',files:[]},
      inputs:{state:'VERIFIED',files:[{...file,object_id:'original',role:'frozen_plan_source',operation_id:'op',file_id:'file',mime:'application/octet-stream'}]}}};
  const controls:{receipt:'unknown'|'completed'|'draft';delay?:Promise<void>;expired?:boolean;unverified?:boolean;active?:boolean}={receipt:'unknown'};
  const content=dispatch==='EXPIRED'?'old':'new';
  const selected=workbook(content),source=await describeAnfFile(workbook(content));
  const draft={scope:responseScope,standard_sha256:source.sha256,file_size:source.size,file_name:source.name,
    preparation:{...preparation,task_id:'new-task',key:''}};
  const writes:{path:string;key:string|null;body:RequestInit['body']}[]=[];
  const reads:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async (url:string,options:RequestInit)=>{
    const {pathname:path,searchParams}=new URL(url,'https://portal.test');
    if(options.method==='GET') {
      reads.push(url);
      if(path==='/api/core/v1/operations')return reply({items:[],next_cursor:null});
      if(controls.delay) await controls.delay;
      if(dispatch) {
        const queued={...completed,state:controls.active?'RUNNING':'QUEUED'};
        if(path==='/api/p4/v1/anf/task-preparations' && searchParams.get('idempotency_key')===key)
          return reply({status:'FOUND',scope:responseScope,task:queued});
        if(path==='/api/p4/v1/tasks/old-task') return reply(queued);
        if(path==='/api/core/v1/me/platform-tasks/old-run' && !controls.unverified)
          return reply({task_id,execution_id:'old-run',brand_id,application_id,module_id:'P4',state:controls.expired?'EXPIRED':dispatch});
        if(path==='/api/core/v1/me') return reply({employee_id,status:'ACTIVE'});
      }
      if(path===preparePath && searchParams.get('idempotency_key')===key && controls.receipt!=='unknown')
        return reply({status:'FOUND',scope:responseScope,preparation,inspection,task:controls.receipt==='draft'?null:completed});
      return reply({detail:'UNAVAILABLE'},503);
    }
    const id=new Headers(options.headers).get('Idempotency-Key');
    writes.push({path,key:id,body:options.body});
    if(path===preparePath && options.method==='POST' && id && id!==key) {
      draft.preparation.key=id;
      const picked=await describeAnfFile((options.body as FormData).get('file') as File);
      draft.standard_sha256=picked.sha256;
      return reply({...draft,sheets:[sheet(content)]});
    }
    if(path===previewPath && options.method==='POST') return reply({...draft,preview_sha256:'b'.repeat(64),additive_checked:false,
      sheets:[{sheet_name:content,data_rows:2,matched_rows:2,unique_count:1,price_flags:[],applied_filters:[],is_baseline:false}]});
    // 在首次冻结时模拟回执丢失，核对提交对象和已保存的设置。
    return reply({detail:'UNAVAILABLE'},503);
  }));
  const view=render(<AnfReviewPreparation scope={scope} device="browser" taskName="新任务" plannedTime={null} onBack={vi.fn()} onDenied={vi.fn()}/>);
  await screen.findByLabelText('Excel 原表');

  async function previewNew() {
    choose(selected);
    await screen.findByRole('region',{name:'原表范围预览'});
    expect(screen.getByText('已选 '+content+' · 本品牌全部商品')).toBeTruthy();
    expect(screen.getByText('新任务')).toBeTruthy();
    expect(screen.queryByText('旧任务')).toBeNull();
    expect(screen.queryByText(/所选文件与原任务不一致/)).toBeNull();
    expect((screen.getByLabelText('活动编号') as HTMLInputElement).value).toBe('');
    expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
    expect((writes[0].body as FormData).get('file')).toBe(selected);
    expect(JSON.parse(writes[1].body as string)).toMatchObject({preparation_id:'new-task',selection:{sheets:[content]}});
    expect(getPendingAnfSubmission(scope)).toEqual(dispatch==='EXPIRED'?null:journal);
    expect(readAnfTaskMetadata(scope,key)).toEqual(settings);
  }
  return {scope,journal,settings,storageKey,controls,reads,writes,previewNew,unmount:view.unmount};
}
function choose(file:File) {
  fireEvent.change(screen.getByLabelText('Excel 原表'),{target:{files:[file]}});
}
async function clickEnabled(name:string) {
  const button=await screen.findByRole('button',{name});
  await waitFor(()=>expect(button.matches(':disabled')).toBe(false));
  fireEvent.click(button);
}

it.each(scopes)('$brand 派发状态查询失败，核对时不登记插件或提醒',async brand=>{
  const {scope,controls,writes,reads}=await setup(brand,'QUEUED');
  choose(workbook('old'));
  controls.unverified=true;
  await clickEnabled('核对并继续原任务');
  await screen.findByText(/尚未确认原任务的执行状态/);
  expect(getPendingAnfSubmission(scope)?.execution_id).toBe('old-run');
  expect(reads).not.toContain('/api/core/v1/operations');
  expect(writes).toEqual([]);
});
it.each(scopes)('$brand 选表后派发过期，核对时不登记插件或提醒',async brand=>{
  const {scope,controls,writes}=await setup(brand,'QUEUED');
  const original=workbook('old');
  choose(original);
  await screen.findByText('旧任务');
  const input=screen.getByLabelText('Excel 原表') as HTMLInputElement;
  Object.defineProperty(input,'value',{value:'plan.xlsx',writable:true});
  controls.expired=true;
  await clickEnabled('核对并继续原任务');
  await screen.findByText(/原任务已过期/);
  expect(getPendingAnfSubmission(scope)).toBeNull();
  expect(writes).toEqual([]);
  expect(input.value).toBe('');
  choose(original);
  await screen.findByRole('region',{name:'原表范围预览'});
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
  expect(screen.getByRole('button',{name:'确认原表并创建任务'})).toBeTruthy();
});
it.each(scopes)('$brand 切回已运行的原表时显示进度提示并可再选新表',async brand=>{
  const {previewNew,controls,writes}=await setup(brand,'QUEUED');
  await previewNew();
  controls.active=true;
  choose(workbook('old'));
  await screen.findByText(/原任务已提交/);
  expect(screen.getByLabelText('Excel 原表')).toBeTruthy();
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
});
it.each(scopes)('$brand 同名同大小但内容不同的表能读取并预览，重选原表仅查原任务',async brand=>{
  const {scope,journal,settings,controls,reads,writes,previewNew}=await setup(brand);
  await previewNew();
  controls.receipt='completed';
  choose(workbook('old'));
  await clickEnabled('核对并继续原任务');
  await screen.findByText(/原任务已结束/);
  expect(screen.queryByRole('region',{name:'原表范围预览'})).toBeNull();
  expect(reads.some(url=>url.includes('idempotency_key='+journal.key))).toBe(true);
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
  expect(findAnfSubmissionForTask(scope,'old-task','old-run')).toMatchObject({key:journal.key,file:journal.file});
  expect(readAnfTaskMetadata(scope,journal.key)).toEqual(settings);
});
it.each(scopes)('$brand 改名不改变原件身份，不新建或重发',async brand=>{
  const {scope,journal,controls,writes}=await setup(brand);
  controls.receipt='completed';
  choose(workbook('old','renamed.xlsx'));
  await clickEnabled('核对并继续原任务');
  await screen.findByText(/原任务已结束/);
  expect(writes).toEqual([]);
  expect(findAnfSubmissionForTask(scope,'old-task','old-run')).toMatchObject({key:journal.key,file:journal.file});
});
it.each(scopes)('$brand 旧单显示排队，但本人派发已过期，打开即归档，重选同一份表可重新读取',async brand=>{
  const {scope,journal,reads,writes,previewNew}=await setup(brand,'EXPIRED');
  expect(reads).toContain('/api/core/v1/me/platform-tasks/old-run');
  expect(reads).toContain('/api/core/v1/me');
  expect(writes).toEqual([]);
  expect(getPendingAnfSubmission(scope)).toBeNull();
  expect(findAnfSubmissionForTask(scope,'old-task','old-run')).toEqual(journal);
  await previewNew();
  expect(writes[0].key).not.toBe(journal.key);
  expect(findAnfSubmissionForTask(scope,'old-task','old-run')).toEqual(journal);
});
it.each(scopes.flatMap(brand=>[{...brand,state:'仍在排队'},{...brand,state:'待确认'}]))(
  '$brand 旧提交$state，同活动的新表不得提交',async brand=>{
  const {scope,journal,settings,reads,writes,previewNew}=await setup(brand,brand.state==='仍在排队'?'QUEUED':undefined);
  if(brand.state==='仍在排队') expect(reads).toContain('/api/core/v1/me/platform-tasks/old-run');
  await previewNew();
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:'P123'}});
  await clickEnabled('确认原表并创建任务');
  const alert=await screen.findByRole('alert');
  expect(alert.textContent).toMatch(/该活动.*原任务.*新表未提交/);
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
  expect(getPendingAnfSubmission(scope)).toEqual(journal);
  expect(readAnfTaskMetadata(scope,journal.key)).toEqual(settings);
});
it.each(scopes.flatMap(brand=>[{...brand,activity:'P123'},{...brand,activity:'P456'}]))(
  '$brand 同活动核实旧稿未冻结才归档，其他活动保留待确认记录，提交 $activity 只使用新文件和新设置',async brand=>{
  const {scope,journal,settings,storageKey,controls,reads,writes,previewNew}=await setup(brand);
  await previewNew();
  const sameActivity=brand.activity===journal.body.parameters.activity_id;
  if(sameActivity) {
    journal.freeze_rejected=true;
    localStorage.setItem(storageKey,JSON.stringify(journal));
    controls.receipt='draft';
  }
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:brand.activity}});
  await clickEnabled('确认原表并创建任务');
  await screen.findByRole('alert');
  expect(reads.filter(url=>url==='/api/core/v1/operations')).toHaveLength(1);
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath,freezePath]);
  expect(writes[2].key).toBe(writes[0].key);
  expect(JSON.parse(writes[2].body as string)).toMatchObject({parameters:{sheets:['new'],activity_id:brand.activity},preview_sha256:'b'.repeat(64)});
  expect(getPendingAnfSubmission(scope,writes[0].key)).toMatchObject({task_id:'new-task',phase:'FREEZE_PENDING',attempted:{create:true}});
  expect(getPendingAnfSubmission(scope,journal.key)).toEqual(sameActivity?null:journal);
  const history=localStorage.getItem(storageKey+':unsubmitted:'+journal.key);
  expect(history).toBe(sameActivity?JSON.stringify(journal):null);
  expect(readAnfTaskMetadata(scope,journal.key)).toEqual(settings);
  const next=readAnfTaskMetadata(scope,writes[0].key!);
  expect(next?.name.display_name).toBe('新任务');
  expect(next?.notification).toBeUndefined();
});
it('冻结结果未确认时，即使当前仍为草稿也不得替换同活动旧提交',async()=>{
  const {scope,journal,controls,writes,previewNew}=await setup(scopes[0]);
  await previewNew();
  controls.receipt='draft';
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:'P123'}});
  await clickEnabled('确认原表并创建任务');
  await screen.findByText(/该活动.*原任务.*新表未提交/);
  expect(getPendingAnfSubmission(scope)).toEqual(journal);
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
});
it('核对旧草稿期间离开授权范围，迟到的回执不能触发新旧任务提交',async()=>{
  const {scope,journal,storageKey,settings,controls,reads,writes,previewNew,unmount}=await setup(scopes[0]);
  await previewNew();
  journal.freeze_rejected=true;
  localStorage.setItem(storageKey,JSON.stringify(journal));
  const previousReads=reads.length;
  let release!:()=>void;
  controls.receipt='draft';
  controls.delay=new Promise(resolve=>{release=resolve;});
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:'P123'}});
  await clickEnabled('确认原表并创建任务');
  await waitFor(()=>expect(reads.slice(previousReads).some(url=>url.startsWith(preparePath+'?')&&url.includes('idempotency_key='+journal.key))).toBe(true));
  unmount();
  await act(async()=>release());
  expect(writes.map(item=>item.path)).toEqual([preparePath,previewPath]);
  expect(getPendingAnfSubmission(scope)).toEqual(journal);
  expect(readAnfTaskMetadata(scope,journal.key)).toEqual(settings);
});
