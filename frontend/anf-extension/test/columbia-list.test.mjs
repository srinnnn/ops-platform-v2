import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {readColumbiaList} from '../extension/columbia-list.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const origin = 'https://master.weimob.com/';
const row = '<tr data-row-key="001"><td>001</td><td>仅供测试</td><td><button>查看</button></td></tr>';
const table = '<table><thead><tr><th>优惠券 ID</th><th>优惠券名称</th><th>操作</th></tr></thead><tbody>' + row + '</tbody></table>';
const pager = '<ul class="klein-pagination"><li>共 21 条</li></ul>';
const html = '<div class="klein-table-wrapper">'+table+pager+'</div>';

function read(body, url = origin, frame = false) {
  const {window} = new JSDOM(body, {url, pretendToBeVisual:true});
  try {
    const {document, location, HTMLElement} = window;
    HTMLElement.prototype.checkVisibility = function () {return !this.closest('[style="display:none"]');};
    HTMLElement.prototype.click = () => assert.fail('禁止点击商家控件');
    Object.defineProperty(HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
    Object.defineProperty(document,'cookie',{get(){assert.fail('禁止读取登录信息');}});
    const before = document.body.innerHTML;
    const result = runInNewContext('(' + readColumbiaList.toString() + ')()', {window:frame ? {top:window} : window, location, document});
    assert.equal(document.body.innerHTML, before);
    return structuredClone(result);
  } finally {window.close();}
}

test('微盟仅返回本页券数与列表总数，列序可变，隐藏行不计数', () => {
  const copy = row.replaceAll('001','002');
  const content = html.replace(row, row + copy + row.replace('<tr ', '<tr aria-hidden="true" '));
  assert.deepEqual(read(content + '<div hidden>' + table + '</div>'), {status:'preview',count:2,total:21});
});
test('登录页、遮罩、非微盟域名或嵌套页面不展示数量', () => {
  for (const url of [origin+'#/login', origin.replace('https','http'), origin.replace('.com','.com.invalid')])
    assert.deepEqual(read(html,url), {status:'wrong'});
  assert.deepEqual(read(html,origin,true), {status:'wrong'});
  for (const login of ['<input type="password">','<input autocomplete="one-time-code">','扫码登录'])
    assert.deepEqual(read(html+login), {status:'wrong'});
  for (const overlay of ['<div role="dialog"></div>','<div class="klein-spin-spinning"></div>','<div aria-busy="true"></div>'])
    assert.deepEqual(read(html+overlay), {status:'incomplete'});
});
test('拒绝多表、重复列、错位、缺失或重复券、名称为空和总数矛盾', () => {
  for (const bad of [
    html+table, html.replace('操作','操作</th><th>优惠券名称'), html.replace('<td>001</td>',''),
    html.replace('<td>', '<td colspan="2">'), html.replace('key="001"','key="002"'),
    html.replaceAll('001','bad'), html.replace(row,''), html.replace(row,row+row),
    html.replace('仅供测试',' \u200b '), table, html.replace(pager,pager+pager), html.replace('共 21 条','共 21 条 共 22 条'),
    table.replace('仅供测试','共 120 条'), html.replace(pager,'')+pager,
    html.replace(pager,'').replace('仅供测试',pager), html.replace(pager,'').replace('仅供测试','共 120 条'), html.replace('21','0'),
    html.replace('21','9999999999999999999')
  ]) assert.deepEqual(read(bad),{status:'incomplete'});
  assert.deepEqual(read(html.replace('优惠券名称','任务名称')), {status:'wrong'});
});
test('微盟只统计明确指定商品的可见行，范围、编号和表格必须一致',()=>{
  const markup='<section class="klein-form-item"><label>适用商品</label>'+
    '<label class="klein-radio-wrapper"><input type="radio" checked>指定商品</label>'+
    html.replace('优惠券 ID','价格').replace('优惠券名称','已选商品').replace('>001<','>1.50<')+'</section>';
  assert.deepEqual(read(markup),{status:'preview',kind:'coupon-products',count:1,total:21,complete:false});
  for (const changed of [markup.replace('指定商品','全部商品'),markup.replace('checked',''),markup.replace('001','?'),
    markup.replace('适用商品','其他')]) assert.deepEqual(read(changed),{status:'incomplete'});
});
test('微盟网页任务仅核对生效中且名称唯一的本页任务',()=>{
  const markup=html.replace('优惠券 ID','状态').replace('优惠券名称','任务名称').replace('>001<','>生效中<');
  assert.deepEqual(read(markup),{status:'preview',kind:'web-tasks',count:1,total:21,complete:false});
  assert.deepEqual(read(markup.replace('生效中','暂停')),{status:'incomplete'});
  assert.deepEqual(read(markup.replace(/<tr data-row-key.*?<\/tr>/,'$&$&')),{status:'incomplete'});
});
