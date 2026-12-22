import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {submitCatalogForm} from '../extension/catalog-submit.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const url = 'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary';
const intent = {
  run_id:'demo_1',brand_code:'BAPE',store_name:'BAPE旗舰店',store_id:'22',operator_id:'357',
  expected_products:10001,expected_parts:2,expected_skus:20000,baseline_ids:['21','32'],
  submitted_after:'2026-12-12T12:34:56Z',contract_version:'simulated',container_format:'ZIP',exclusive_operator:true
};
const html = '<title>BAPE旗舰店-智慧商城</title><header><span data-current-shop="BAPE旗舰店">BAPE旗舰店</span>' +
  '<span data-current-shop-id="22">22</span><span data-operator-id="357">357</span></header>' +
  '<div role="dialog"><div role="tab" aria-selected="true">批量导出</div>' +
  '<div role="tab" aria-selected="true">商品库</div>' +
  '<label><input type="radio" value="allGoods" checked>全部商品</label>' +
  '<button type="button">提 交</button></div>';
function simulate({body=html,href=url,change={},frame=false,throws=false,times=1} = {}) {
  const {window} = new JSDOM(body,{url:href,pretendToBeVisual:true});
  try {
    const {document,HTMLElement,location}=window;
    HTMLElement.prototype.checkVisibility=function(){return !this.closest('[style="display:none"]');};
    Object.defineProperty(HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
    const clicks=[];
    HTMLElement.prototype.click=function(){
      clicks.push(this.tagName);
      if (throws) throw Error('回执未知');
    };
    const results=Array.from({length:times},()=>runInNewContext('('+submitCatalogForm.toString()+')(intent)',
      {window:frame?{top:window}:window,document,location,intent:{...intent,...change}}));
    return {clicks,results};
  } finally {window.close();}
}
function reject(config){
  assert.deepEqual(simulate(config),{clicks:[],results:[false]},JSON.stringify(config));
}
test('只点击本次已选全部商品的唯一按钮，重复调用或点击后中断均不重提',()=>{
  for(const throws of [false,true]){
    const expected={clicks:['BUTTON'],results:[!throws,false]};
    assert.deepEqual(simulate({throws,times:2}),expected);
    assert.deepEqual(simulate({body:html.replaceAll('BAPE','AAPE').replaceAll('22','39'),
      change:{brand_code:'AAPE',store_name:'AAPE旗舰店',store_id:'39'},throws,times:2}),expected);
  }
});
test('缺任务、店铺、操作员或分卷依据不点击',()=>{
  for(const change of [{brand_code:'AAPE'},{brand_code:'OTHER'},{store_name:'其他店'},{store_id:'41'},
    {operator_id:'356'},{operator_id:357},{exclusive_operator:false},{container_format:'XLSX'},
    {expected_parts:1},{baseline_ids:['2','2']},{run_id:''},{expected_products:0},{expected_skus:0},
    {expected_products:200001,expected_parts:21},{expected_skus:2000001},
    {submitted_after:'invalid'},{contract_version:''}]) reject({change});
});
test('拒绝地址变更、嵌入页、加载登录和遮罩',()=>{
  for(const href of [url+'?shop=22',url.replace('.com','.com.invalid'),url.replace('commoditylibrary','price')])
    reject({href});
  reject({frame:true});
  for(const overlay of ['欢迎登录','安全验证','<input type=password>','<div aria-busy=true></div>',
    '<div class="ant-modal-mask"></div>','<div role=dialog></div>','<iframe></iframe>'])
    reject({body:html+overlay});
});
test('拒绝矛盾或不可见证据、选项错位、危险跳转和重复按钮',()=>{
  for(const body of [
    html.replace('>22<','>32<'),html.replace('>357<','>351<'),html.replace('>BAPE旗舰店</span>','>其他店</span>'),
    html.replace('data-operator-id','hidden data-operator-id'),html.replace('data-current-shop-id','data-shop-id'),
    html+'<header></header>',html+'<span data-operator-id="357">357</span>',
    html.replace('商品库','销售价'),html.replace('全部商品','当前商品'),html.replace('allGoods','someGoods'),
    html.replace('checked',''),html.replace('checked','checked hidden'),html.replace('checked','checked disabled'),html.replace('true','false'),
    html.replace('<button','<a href="/other"></a><button'),html.replace('<button','<button formaction="/other"'),
    html.replace('<button','<button disabled'),html.replace('<button','<button style="display:none"'),
    html.replace('提 交','确认'),html+'<button>提交</button>',html.replace('<button','<button onclick="x()"')
  ])reject({body});
});
