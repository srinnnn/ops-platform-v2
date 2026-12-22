import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {crc32,deflateRawSync} from 'node:zlib';
import {syntheticContract,page} from '../fixtures/catalog-contract.mjs';
import {verifyCatalogArchive,verifyBapeArchive} from '../extension/catalog-archive.mjs';
import {catalogStep} from '../extension/catalog-export.mjs';

// Container-only fixture. The integration script exercises real workbooks and P4.
function archive(names=['first.xlsx','second.xlsx'],compress=false,payload){
  const data=[],entries=[];
  let offset=0;
  for(const label of names){
    const name=Buffer.from(label);
    const raw=payload??Buffer.from('fixture '+label);
    const bytes=compress?deflateRawSync(raw):raw;
    const header=Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(compress?8:0,8);
    header.writeUInt32LE(crc32(raw),14);
    header.writeUInt32LE(bytes.length,18);
    header.writeUInt32LE(raw.length,22);
    header.writeUInt16LE(name.length,26);
    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central,6,4,30);
    central.writeUInt32LE(offset,42);
    entries.push(central,name);
    data.push(header,name,bytes);
    offset+=header.length+name.length+bytes.length;
  }
  const directory=Buffer.concat(entries);
  const footer=Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(names.length,8);
  footer.writeUInt16LE(names.length,10);
  footer.writeUInt32LE(directory.length,12);
  footer.writeUInt32LE(offset,16);
  return Buffer.concat([...data,directory,footer]);
}

test('仅 BAPE 双卷允许超过原 10 MiB 限制，其他目录仍拒收',async()=>{
  const large=archive(undefined,false,Buffer.alloc(5*1024*1024));
  await assert.rejects(verifyCatalogArchive(large,2),/CATALOG_ARCHIVE/);
  assert.equal(await verifyBapeArchive(large,2),2);
  await assert.rejects(verifyBapeArchive(large,1),/CATALOG_ARCHIVE/);
});

function setup(){
  const start=Date.parse('2026-12-16T03:00:00Z');
  const context={brand:'BAPE',brand_id:'b3fcfcc319ba669fae2a92780cc62601',tool:'bape',
    employee_id:'owner',task_id:'task',execution_id:'run',standard_sha256:'1'.repeat(64),
    shop_id:'22',store_name:'BAPE',operation:'price_review',application_id:'p4-bape-price-verification'};
  const {contract,evidence}=syntheticContract(context,'123');
  const receipt={task_id:'task',execution_id:'run',result_id:'task',result_sha256:'b'.repeat(64),output_sha256:'a'.repeat(64),
    capture_sha256:createHash('sha256').update(archive()).digest('hex'),
    file_archive:{state:'VERIFIED',inputs:{state:'VERIFIED',files:[{file_id:'original',sha256:context.standard_sha256}]},
      output:{state:'VERIFIED',files:[{file_id:'file',sha256:'a'.repeat(64)}]}}};
  const actor={operator_id:'123',store_id:'22',store_name:'BAPE'};
  const row={id:'2',userId:'123',storeId:'22',eventType:'catalog',queryContent:{type:2,storeId:'22'},
    createTime:new Date(start+1000).toISOString(),eventStatus:3,successCount:10001,failureCount:0,fileName:'catalog.zip',filePath:'synthetic-path'};
  const baseline=[{...row,id:'1',createTime:new Date(start-1000).toISOString()}];
  const result={clicks:0,downloads:0,uploads:0,active:true,actor,row,receipt,rows:[row],baseline};
  const merchant={
    identity:()=>actor,inventory:()=>({complete:true,selling:4001,warehouse:6000,skus:12000}),
    submit:()=>{result.clicks++;return {clicked:true,status:200,body:{statusCode:'100010',msg:'success'}};},
    history:()=>({pages:[page(result.clicks?result.rows:baseline)]}),
    download:(id,name)=>{
      result.downloads++;
      return {id,name,complete:true,workbookCount:2,bytes:archive()};
    }
  };
  const log=new Map();
  const params={context,contract,evidence,merchant,approval:{...context,confirmed:true},
    now:()=>start+(result.clicks?2000:0),checkpoint:async()=>result.active,
    journal:{get:key=>structuredClone(log.get(key)),advance:(key,phase,next)=>{
      if ((log.get(key)?.phase??null)!==phase)return false;
      log.set(key,next);
      return true;
    }},
    upload:async(path,form)=>{
      result.uploads++;
      assert.equal(path,'/api/p4/v1/tasks/task/bape-capture');
      const facts=result.facts=JSON.parse(form.get('metadata'));
      assert.equal(facts.file.task_id,'2');
      assert.equal(facts.intent.expected_parts,2);
      assert.equal(facts.file.workbook_count,2);
      return receipt;
    }
  };
  return Object.assign(result,{params,log,merchant,run:()=>catalogStep(params)});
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
  for(const change of [f=>f.actor.store_id='99',f=>f.active=false,f=>f.params.contract.exclusive_operator=false]){
    const f=setup();change(f);
    await assert.rejects(f.run());
    assert.equal(f.clicks,0);
  }
});
for(const [phase,action] of [['submitting','提交'],['uploading','上传']]){
  for(const [reason,change] of [['换人',f=>f.params.context.employee_id='other'],['撤权',f=>f.active=false]]){
    test(action+'前等待店铺身份时'+reason+'，不再提交或上传，唤醒后也不重放',async()=>{
      const f=setup();
      let before;
      f.merchant.identity=async()=>{
        if(f.log.get('task')?.phase===phase){
          await Promise.resolve();
          before=[f.clicks,f.uploads];
          change(f);
        }
        return f.actor;
      };
      await assert.rejects(f.run(),/INACTIVE/);
      assert.deepEqual(before,[phase==='submitting'?0:1,0]);
      assert.deepEqual([f.clicks,f.uploads],before);
      f.params.context.employee_id='owner';
      f.active=true;
      assert.equal((await f.run()).state,phase==='submitting'?'verify-submission':'verify-upload');
      assert.deepEqual([f.clicks,f.uploads],before);
    });
  }
}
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
  f.row.eventStatus=2;
  assert.equal((await f.run()).state,'waiting');
  f.row.id='4';
  await assert.rejects(f.run(),/CHANGED/);
  assert.equal(f.downloads,0);
  f.row.id='2';f.row.eventStatus=3;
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
    r=>delete r.capture_sha256,r=>r.capture_sha256=r.output_sha256,r=>r.capture_sha256=r.file_archive.inputs.files[0].sha256,
    r=>r.file_archive.output.files[0].sha256='f'.repeat(64),r=>r.result_id='other']){
    const f=setup();
    corrupt(f.receipt);
    await assert.rejects(f.run(),/RECEIPT/);
    assert.equal((await f.run()).state,'verify-upload');
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
  }
});

test('相同分卷数的另一份 ZIP 不可沿用归档回执，重启后也不重传',async()=>{
  const f=setup(), get=f.merchant.download;
  f.merchant.download=(id,name)=>({...get(id,name),bytes:archive(['another.xlsx','second.xlsx'])});
  await assert.rejects(f.run(),/RECEIPT/);
  assert.notEqual(f.log.get('task').sha256,f.receipt.capture_sha256);
  assert.equal((await f.run()).state,'verify-upload');
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
});

test('重启时回执缺少或不再对应原始 ZIP 摘要，只能核实原上传',async()=>{
  for(const damage of [state=>delete state.result.capture_sha256,state=>state.sha256='2'.repeat(64)]){
    const f=setup();
    const result=await f.run();
    assert.equal(result.capture_sha256,f.receipt.capture_sha256);
    damage(f.log.get('task'));
    assert.equal((await f.run()).state,'verify-upload');
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
  }
});

test('上传中换人或撤权后不展示原单回执，已归档后也需核实原任务',async()=>{
  for(const change of [f=>f.active=false,f=>f.params.context.employee_id='another']){
    const f=setup(),upload=f.params.upload;
    f.params.upload=async(...args)=>{
      const receipt=await upload(...args);
      change(f);
      return receipt;
    };
    await assert.rejects(f.run(),/INACTIVE/);
    f.params.context.employee_id='owner';
    f.active=true;
    assert.equal((await f.run()).state,'verify-upload');
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
  }
  const f=setup();
  assert.equal((await f.run()).state,'archived');
  f.active=false;
  await assert.rejects(f.run(),/INACTIVE/);
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
});

test('按商家原始回执和分页记录认单，排除提交前同店导出，上海时间与数字编号不依赖本机设置',async()=>{
  const f=setup();
  Object.assign(f.params,syntheticContract(f.params.context,'123','v1','10'));
  Object.assign(f.row,{id:2,storeId:22,userId:123,eventType:10,eventStatus:'3',
    queryContent:JSON.stringify({storeId:22,type:2,page:1,pageSize:20,pageOrders:[]}),
    createTime:'2026-12-16 11:00:01'});
  f.merchant.submit=()=>{
    f.clicks++;
    return {clicked:true,status:200,body:{statusCode:100010,msg:'success',rid:'9999'}};
  };
  f.merchant.history=()=>({pages:f.clicks
    ?[page([{...f.row,id:'9999',userId:456},{...f.row,id:'987',storeId:23},f.row],true),page(f.baseline)]
    :[page(f.baseline)]});
  const get=f.merchant.download;
  f.merchant.download=(id,name)=>({...get(id,name),bytes:archive(undefined,true)});
  f.receipt.capture_sha256=createHash('sha256').update(archive(undefined,true)).digest('hex');
  assert.equal((await f.run()).state,'archived');
  assert.deepEqual(f.facts.intent.baseline_ids,['1']);
  assert.equal(f.facts.intent.expected_products,10001);
  assert.equal(f.facts.intent.expected_skus,12000);
  assert.equal(f.facts.file.created_at,'2026-12-16T11:00:01+08:00');
  assert.equal(f.facts.file.task_id,'2');
  assert.equal(f.log.has('export:22:123:2'),true);
  assert.equal(f.log.has('export:22:123:9999'),false);
  assert.doesNotMatch(JSON.stringify([...f.log]),/synthetic-path|operator_name|evidence_file|9999/);
});

test('本人确认须涵盖品牌、任务操作、应用和原标准表，证据和店铺归属缺一不导出',async()=>{
  for(const change of [{operation:'another'},{tool:'aape'},{application_id:'other'},{brand_id:'c'.repeat(32)},
      {store_name:'other'},{brand:'AAPE'},{task_id:'another'}]){
    const f=setup();
    Object.assign(f.params.approval,change);
    await assert.rejects(f.run(),/CONFIRMATION/);
    assert.equal(f.clicks,0);
  }
  for(const change of [f=>f.params.evidence[5]^=1,f=>f.params.contract.store_id='23',
      f=>f.params.contract.brand_code='AAPE',f=>f.params.contract.binding_window_seconds=121,
      f=>f.params.contract.record_status_values.pending.push('4'),f=>f.params.contract.identity_encoding='other',
      f=>f.params.contract.operator_name='unnecessary',f=>f.params.contract.evidence_file='../file',
      f=>f.params.contract.all_goods_query.sku='filtered',f=>f.params.contract.operator_id='456',
      f=>f.params.context.contract_version='other',f=>f.actor.operator_id='456']){
    const f=setup();change(f);
    await assert.rejects(f.run(),/CONTRACT|EVIDENCE|IDENTITY/);
    assert.equal(f.clicks,0);
  }
});

test('检查证明即便摘要一致也必须逐项齐全，重启后不可更换当次依据',async()=>{
  const f=setup();
  const original=JSON.parse(new TextDecoder().decode(f.params.evidence));
  const replace=proof=>{
    f.params.evidence=new TextEncoder().encode(JSON.stringify(proof));
    f.params.contract.evidence_sha256=createHash('sha256').update(f.params.evidence).digest('hex');
  };
  for(const field of Object.keys(original.checks)){
    replace({...original,checks:{...original.checks,[field]:false}});
    await assert.rejects(f.run(),/EVIDENCE/);
    assert.equal(f.clicks,0);
  }
  replace(original);
  f.row.eventStatus='0';
  assert.equal((await f.run()).state,'waiting');
  replace({...original,changed:true});
  await assert.rejects(f.run(),/SCOPE/);
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,0,0]);
});

test('销售中与仓库总量、价格 SKU 总数或提交前记录不完整时不提交',async()=>{
  for(const change of [{selling:undefined},{warehouse:undefined},{warehouse:-1},{selling:'4001'},
      {selling:0,warehouse:0},{complete:false},{skus:0},{skus:2000001},{selling:200000}]){
    const f=setup(),inventory=f.merchant.inventory;
    f.merchant.inventory=()=>({...inventory(),...change});
    await assert.rejects(f.run(),/INVENTORY/);
    assert.equal(f.clicks,0);
  }
  for(const history of [()=>({pages:[]}),f=>({pages:[page(f.baseline,true)]}),
      f=>({pages:[{...page(f.baseline),status:503}]}),f=>({pages:[page(f.baseline,true),page(f.baseline)]})]){
    const f=setup();
    f.merchant.history=()=>history(f);
    await assert.rejects(f.run(),/HISTORY/);
    assert.equal(f.clicks,0);
  }
});

test('业务码、HTTP 状态、确认信息或追踪号格式异常，只核实原提交，不重复导出',async()=>{
  for(const patch of [{status:500},{body:{statusCode:'100010',msg:'unknown'}},
      {body:{statusCode:'100010',msg:'success',rid:'bad trace'}},
      {body:{statusCode:'100011',msg:'success'}},{body:null}]){
    const f=setup(),submit=f.merchant.submit;
    f.merchant.submit=()=>({...submit(),...patch});
    await assert.rejects(f.run(),/UNCONFIRMED/);
    assert.equal((await f.run()).state,'verify-submission');
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,0,0]);
  }
});

test('重复页、次序改变、无效时间及异常记录结构均不得认领',async()=>{
  for(const pages of [row=>[page([row],true),page([row])],row=>[page([row],true)],
      row=>[page([{...row,id:'9',createTime:'2026-12-16 11:00:00'}],true),page([row])],
      row=>[page([{...row,createTime:'2026-02-30 11:00:01'}])],
      row=>[page([{...row,id:9007199254740992}])],row=>[page([{...row,eventStatus:4}])],
      row=>[page([{...row,state:'ready',eventStatus:undefined}])],row=>[page([{...row,filePath:true}])],
      row=>[page([{...row,queryContent:'invalid'}])],row=>[page([{...row,queryContent:{type:2,storeId:'23'}}])],
      row=>[page([{...row,queryContent:{type:'2',storeId:'22'}}])],row=>[page([{...row,eventType:'filtered'}])]]){
    const f=setup();
    f.merchant.history=()=>({pages:f.clicks?pages(f.row):[page(f.baseline)]});
    await assert.rejects(f.run(),/HISTORY|AMBIGUOUS|INCOMPLETE/);
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,0,0]);
  }
});

test('无同店本人新记录只等待，已绑定记录须有成功计数、文件位置和文件名',async()=>{
  const f=setup();
  f.rows=[{...f.row,id:'9',createTime:'2026-12-16 11:00:31'},
    {...f.row,id:'8',userId:'999'},{...f.row,id:'7',storeId:'99'},...f.baseline,
    {...f.row,id:'6',createTime:'2026-12-16 10:59:57'}];
  assert.equal((await f.run()).state,'verify-export');
  f.rows=[f.row];
  for(const eventStatus of ['0',1,'2',3]){
    Object.assign(f.row,{eventStatus,filePath:null,fileName:null});
    assert.equal((await f.run()).state,'waiting');
  }
  assert.equal(f.downloads,0);
  f.row.filePath='synthetic';
  await assert.rejects(f.run(),/INCOMPLETE/);
  f.row.fileName='catalog.zip';
  assert.equal((await f.run()).state,'archived');
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
});

test('取件过程中原记录消失、变更、出现竞争导出或授权已撤销，均不上传',async()=>{
  for(const change of [f=>f.rows=[],f=>f.row.id='3',f=>f.row.createTime='2026-12-16 11:00:00',
      f=>f.row.fileName='other.zip',f=>f.row.eventStatus=2,
      f=>f.rows.push({...f.row,id:'7'}),f=>f.actor.store_name='other',f=>f.active=false]){
    const f=setup(),get=f.merchant.download;
    f.merchant.download=(id,name)=>{const result=get(id,name);change(f);return result;};
    await assert.rejects(f.run());
    assert.equal(f.uploads,0);
  }
});

test('核对压缩包真实分卷、文件名、大小和校验和，不依赖下载方报告的数量',async()=>{
  for(const bad of [
    ()=>new Uint8Array([1,2,3]),()=>archive(['one.xlsx']),()=>archive(['same.xlsx','same.xlsx']),
    ()=>archive(['../a.xlsx','b.xlsx']),()=>archive(['a.xlsx','note.txt']),
    ()=>{const bytes=archive();bytes[41]^=1;return bytes;},
    ()=>{const bytes=archive();bytes[6]|=1;return bytes;},
    ()=>{const bytes=archive();return bytes.subarray(0,-1);},
    ()=>{const bytes=archive();const directory=bytes.readUInt32LE(bytes.length-6);
      bytes.writeUInt32LE(0xa0000000,directory+38);return bytes;},
    ()=>{const bytes=archive();const directory=bytes.readUInt32LE(bytes.length-6);
      bytes.writeUInt32LE(0x20000000,directory+24);return bytes;}
  ]){
    const f=setup(),get=f.merchant.download;
    f.merchant.download=(id,name)=>({...get(id,name),bytes:bad()});
    await assert.rejects(f.run(),/ARCHIVE/);
    assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,0]);
  }
});

test('取件中断后只允许继续原导出、原文件，不重提或领取更名件',async()=>{
  const f=setup(),get=f.merchant.download;
  f.merchant.download=()=>{throw Error('interrupted');};
  await assert.rejects(f.run(),/interrupted/);
  assert.equal(f.log.get('task').phase,'downloading');
  f.merchant.download=get;
  f.row.fileName='replaced.zip';
  await assert.rejects(f.run(),/CHANGED/);
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,0,0]);
  f.row.fileName='catalog.zip';
  assert.equal((await f.run()).state,'archived');
  assert.deepEqual([f.clicks,f.downloads,f.uploads],[1,1,1]);
});
