// Local fixture transport for scripts/check_chrome_catalog_integration.py.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import {catalogStep, verifyCatalogReceipt} from '../extension/catalog-export.mjs';

const {task, metadata:{intent,file}, zip, receipt}=JSON.parse(readFileSync(0,'utf8'));
if (receipt) {
  assert.equal(verifyCatalogReceipt(task,receipt).state,'archived');
  console.log(JSON.stringify({verified:true}));
} else {
  const {JSDOM}=createRequire(new URL('../../frontend/package.json',import.meta.url))('jsdom');
  const {store_id,store_name,operator_id}=intent;
  const {window}=new JSDOM(`<header><span data-current-shop></span><span data-current-shop-id></span>
    <span data-operator-id></span></header><div role="dialog">
    <span role="tab" aria-selected="true">批量导出</span><span role="tab" aria-selected="true">商品库</span>
    <label><input type="radio" value="allGoods" checked>全部商品</label><button type="button">提 交</button></div>`,
    {url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary',pretendToBeVisual:true});
  const {document,location,HTMLElement}=window;
  document.title=store_name+'-智慧商城';
  for(const [key,value] of Object.entries({'data-current-shop':store_name,'data-current-shop-id':store_id,'data-operator-id':operator_id})){
    const node=document.querySelector('['+key+']');
    node.setAttribute(key,value);
    node.textContent=value;
  }
  HTMLElement.prototype.checkVisibility=()=>true;
  Object.defineProperty(HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  const log=new Map();
  let clicked=0, output;
  document.querySelector('button').addEventListener('click',()=>{clicked++;});
  const context={...task,store_name};
  const sent=Error('fixture handoff');
  await assert.rejects(catalogStep({
    context,approval:{...context,confirmed:true},
    contract:{brand:task.brand,shop_id:store_id,store_name,version:intent.contract_version,
      exclusive:true,windowSeconds:60,eventType:'CATALOG'},
    checkpoint:async()=>true, now:()=>Date.parse(clicked?file.downloaded_at:intent.submitted_after),
    journal:{get:async key=>log.get(key),advance:async(key,phase,next)=>{
      assert.equal(log.get(key)?.phase??null,phase);
      log.set(key,next);
      return true;
    }},
    merchant:{
      identity:()=>({store_id,store_name,operator_id}),
      inventory:()=>({products:1,skus:1,complete:true,baseline:[]}),
      submit:(func,intent)=>({
        clicked:runInNewContext('('+func.toString()+')(intent)',{window,document,location,intent}),
        statusCode:'100010',msg:'success'
      }),
      history:()=>{
        assert.equal(clicked,1);
        return {complete:true,rows:[{id:file.task_id,userId:operator_id,storeId:store_id,
          queryContent:{storeId:store_id,type:2},eventType:'CATALOG',createTime:file.created_at,
          state:'ready',successCount:1,failureCount:0,fileName:file.file_name}]};
      },
      download:(id,name)=>({id,name,complete:true,workbookCount:1,bytes:Buffer.from(zip,'base64')})
    },
    upload:async(path,form)=>{
      output={path,metadata:JSON.parse(form.get('metadata')),zip:Buffer.from(await form.get('file').arrayBuffer()).toString('base64')};
      throw sent;
    }
  }),error=>error===sent);
  assert.equal(log.get(task.task_id).phase,'uploading');
  console.log(JSON.stringify(output));
  window.close();
}
