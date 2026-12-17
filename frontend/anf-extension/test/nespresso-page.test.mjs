import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {readVisibleMerchant} from '../extension/merchant-visible.mjs';

const {JSDOM}=createRequire(new URL('../../frontend/package.json',import.meta.url))('jsdom');
const selection='<div aria-selected="true">商品 ID 123 营销 ID 789</div>';
const headings=['商品 ID','营销 ID','SKU ID','规格','闪降活动价','预估闪降到手价'];
const rows=[['123','789','810','原味','99','50'],['123','789','811','原味','105','50']];
function inspect(values,fields=headings,selected=selection,origin='https://work.taobao.com'){
  const tr=cells=>'<tr>'+cells.map(s=>'<td>'+s+'</td>').join('')+'</tr>';
  const dom=new JSDOM('<header data-shop-id="928"></header>'+selected+'<table>'+[fields,...values].map(tr).join('')+'</table>',
    {url:origin+'/',pretendToBeVisual:true});
  const {window}=dom;
  try {
    Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
    window.HTMLElement.prototype.checkVisibility=()=>true;
    const input=window.document.body.innerHTML;
    const value=runInNewContext('('+readVisibleMerchant.toString()+')("nespresso",location.origin,"928")',
      {window,document:window.document,location:window.location});
    assert.equal(window.document.body.innerHTML,input);
    return structuredClone(value);
  } finally {window.close();}
}
test('雀巢同名规格按独立 SKU 分开读取，只显示闪降活动价范围',()=>{
  for(const site of ['https://work.taobao.com','https://myseller.taobao.com']){
    assert.deepEqual(inspect(rows,headings,selection,site),
      {status:'preview',kind:'flash-prices',count:2,low:'99',high:'105',complete:false});
  }
});
test('雀巢切换商品或报名后残留价格行、同一 SKU 重复、缺编号及未选中时不报数',()=>{
  for(const [index,value] of [[0,'124'],[1,'799'],[2,'810'],[2,''],[0,'1234']]){
    const different=structuredClone(rows);
    different[1][3]='其他规格';
    different[1][index]=value;
    assert.deepEqual(inspect(different),{status:'incomplete'});
  }
  assert.deepEqual(inspect([rows[0]],headings,selection.replace('aria-selected="true"','class="unselected"')),{status:'incomplete'});
  assert.deepEqual(inspect([rows[0].concat('810')],headings.concat('SKU ID')),{status:'incomplete'});
});
test('雀巢没有 SKU 列时仍保留单一规格，重名或所选商品与营销编号不唯一时不报数',()=>{
  const fields=['规格','闪降活动价'];
  const single=[['原味','29.90']];
  assert.equal(inspect(single,fields).low,'29.90');
  assert.deepEqual(inspect(single.concat(single),fields),{status:'incomplete'});
  assert.deepEqual(inspect(single,fields,selection+selection.replace('789','790')),{status:'incomplete'});
});
test('未选中标识和规格中冲突的商品或营销编号不显示为所选商品价格',()=>{
  const fields=['规格','闪降活动价'];
  const single=[['原味','29.90']];
  for(const state of ['not-selected','row-unselected','selected-disabled']){
    assert.deepEqual(inspect(single,fields,selection.replace('aria-selected="true"','class="'+state+'"')),{status:'incomplete'});
  }
  for(const suffix of ['商品 ID 456','营销 ID：999','商品 ID 123 营销 ID 999','商品 ID 123 商品 ID 456']){
    assert.deepEqual(inspect([['原味 '+suffix,'29.90']],fields),{status:'incomplete'});
  }
  assert.equal(inspect([['原味 商品 ID 123 营销 ID 789','29.90']],fields).low,'29.90');
});
