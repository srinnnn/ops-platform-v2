import assert from 'node:assert/strict';
import {test} from 'node:test';
import {catalogStep} from '../extension/catalog-export.mjs';

function setup(){
  const start=Date.parse('2026-12-16T03:00:00Z');
  const context={brand:'BAPE',brand_id:'b3fcfcc319ba669fae2a92780cc62601',tool:'bape',
    employee_id:'owner',task_id:'task',execution_id:'run',standard_sha256:'1'.repeat(64),
    shop_id:'22',store_name:'BAPE',operation:'price_review',application_id:'p4-bape-price-verification'};
  const contract={brand:'BAPE',shop_id:'22',store_name:'BAPE',exclusive:true,version:'v1',windowSeconds:30,eventType:'catalog'};
  const receipt={task_id:'task',execution_id:'run',result_id:'task',result_sha256:'b'.repeat(64),output_sha256:'a'.repeat(64),
    file_archive:{state:'VERIFIED',inputs:{state:'VERIFIED',files:[{file_id:'original',sha256:context.standard_sha256}]},
      output:{state:'VERIFIED',files:[{file_id:'file',sha256:'a'.repeat(64)}]}}};
  const actor={operator_id:'123',store_id:'22',store_name:'BAPE'};
  const row={id:'2',userId:'123',storeId:'22',eventType:'catalog',queryContent:{type:2,storeId:'22'},
    createTime:new Date(start+1000).toISOString(),state:'ready',successCount:10001,failureCount:0,fileName:'catalog.zip'};
  const result={clicks:0,downloads:0,uploads:0,active:true,actor,row,receipt,rows:[{id:'1'},row]};
  const merchant={
    identity:()=>actor,inventory:()=>({complete:true,baseline:['1'],products:10001,skus:12000}),
    submit:()=>{result.clicks++;return {clicked:true,statusCode:'100010',msg:'success'};},history:()=>({complete:true,rows:result.rows}),
    download:(id,name)=>{
      result.downloads++;
      return {id,name,complete:true,workbookCount:2,bytes:new Uint8Array([1,2,3])};
    }
  };
  const log=new Map();
  const params={context,contract,merchant,approval:{...context,confirmed:true},
    now:()=>start+(result.clicks?2000:0),checkpoint:async()=>result.active,
    journal:{get:key=>structuredClone(log.get(key)),advance:(key,phase,next)=>{
      if ((log.get(key)?.phase??null)!==phase)return false;
      log.set(key,next);
      return true;
    }},
    upload:async(path,form)=>{
      result.uploads++;
      assert.equal(path,'/api/p4/v1/tasks/task/bape-capture');
      const facts=JSON.parse(form.get('metadata'));
      assert.equal(facts.file.task_id,'2');
      assert.equal(facts.intent.expected_parts,2);
      assert.equal(facts.file.workbook_count,2);
      return receipt;
    }
  };
  return Object.assign(result,{params,merchant,run:()=>catalogStep(params)});
}
test('双击确认和重复唤醒只提交一次，已核实归档的任务不再读取商家',async()=>{
  const f=setup();
  const replies=await Promise.allSettled([f.run(),f.run()]);
  assert.equal(replies.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await f.run()).state,'archived');
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
});
test('没有本人本单确认、合同不符、换店或授权中止时不发起导出',async()=>{
  for(const change of [{confirmed:false},{employee_id:'other'},{execution_id:'else'},{standard_sha256:'0'.repeat(64)},{shop_id:'99'}]){
    const f=setup();
    Object.assign(f.params.approval,change);
    await assert.rejects(f.run(),/CONFIRMATION/);
    assert.equal(f.clicks,0);
  }
  for(const change of [f=>f.actor.store_id='99',f=>f.active=false,f=>f.params.contract.exclusive=false]){
    const f=setup();change(f);
    await assert.rejects(f.run());
    assert.equal(f.clicks,0);
  }
});
test('未点击或回执丢失时不得认领时间相邻的其他导出',async()=>{
  for(const submit of [()=>false,()=>{throw Error('lost');},()=>({clicked:true})]){
    const f=setup();
    f.merchant.submit=submit;
    await assert.rejects(f.run());
    assert.equal((await f.run()).state,'verify-submission');
    assert.equal(f.downloads,0);
  }
});
test('同一店铺和操作员的同一导出只能归属一张任务',async()=>{
  const f=setup(), other=setup();
  await f.run();
  other.params.journal=f.params.journal;
  other.params.context.task_id=other.params.approval.task_id='second';
  await assert.rejects(other.run(),/OTHER_TASK/);
  assert.equal(other.downloads,0);
});
test('已接收后只查历史，等待唯一原单；同一时段多单或筛选范围变化不取件',async()=>{
  const f=setup();
  f.rows=[];
  assert.equal((await f.run()).state,'verify-export');
  f.rows=[f.row,{...f.row,id:'3'}];
  await assert.rejects(f.run(),/AMBIGUOUS/);
  f.rows=[{...f.row,queryContent:{...f.row.queryContent,sku:'x'}}];
  await assert.rejects(f.run(),/AMBIGUOUS/);
  f.rows=[f.row];
  f.row.state='pending';
  assert.equal((await f.run()).state,'waiting');
  f.row.id='4';
  await assert.rejects(f.run(),/CHANGED/);
  assert.equal(f.downloads,0);
  f.row.id='2';f.row.state='ready';
  assert.equal((await f.run()).state,'archived');
  assert.equal(f.clicks,1);
});
test('失败件、错文件、分卷不齐、下载时撤权或换人都不能上传',async()=>{
  for(const change of [f=>f.row.failureCount=1,f=>f.row.successCount=1,f=>f.row.fileName='../file.zip',
    (f,file)=>{if(file.bytes)f.active=false;},(f,file)=>{if(file.bytes)f.actor.operator_id='456';},(_,file)=>file.name='wrong.zip',
    (_,file)=>file.workbookCount=1,(_,file)=>file.complete=false,(_,file)=>file.id='3']){
    const f=setup();
    const read=f.merchant.download;
    f.merchant.download=(...args)=>{const file=read(...args);change(f,file);return file;};
    change(f,{});
    await assert.rejects(f.run());
    assert.equal(f.uploads,0);
  }
});
test('上传丢回执或归档不符只允许核实，不重导、不重传',async()=>{
  for(const corrupt of [r=>r.file_archive.state='PENDING',r=>r.file_archive.inputs.state='PENDING',
    r=>r.file_archive.inputs.files[0].sha256='0'.repeat(64),r=>r.execution_id='other',r=>r.file_archive.output.state='PENDING',
    r=>r.file_archive.output.files[0].sha256='f'.repeat(64),r=>r.result_id='other']){
    const f=setup();
    corrupt(f.receipt);
    await assert.rejects(f.run(),/RECEIPT/);
    assert.equal((await f.run()).state,'verify-upload');
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
  }
});
