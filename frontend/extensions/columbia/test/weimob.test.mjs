import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import collector from '../collector.mjs';
import {WEIMOB_ORIGIN, readWeimobPage} from '../weimob-reader.mjs';

const {JSDOM} = createRequire(new URL('../../../frontend/package.json', import.meta.url))('jsdom');
const script = readFileSync(new URL('../weimob-content.js', import.meta.url), 'utf8');
const url = WEIMOB_ORIGIN + '/';
const namespace = collector.namespace;

function read(html, address = url, frame = false) {
  const {window} = new JSDOM(html, {url: address, pretendToBeVisual: true});
  const {document, location, HTMLElement} = window;
  try {
    const before = document.body.innerHTML;
    Object.defineProperty(HTMLElement.prototype, 'innerText', {get() { return this.textContent; }});
    HTMLElement.prototype.checkVisibility = function () { return !this.closest('[style="display:none"]'); };
    HTMLElement.prototype.click = () => assert.fail('禁止点击');
    window.HTMLFormElement.prototype.submit = () => assert.fail('禁止提交');
    Object.defineProperty(document, 'cookie', {get() { assert.fail('禁止读取登录凭据'); }});
    let listener;
    const runtime = {id: 'extension', onMessage: {addListener(fn) { listener = fn; }}};
    runInNewContext(script, {chrome: {runtime}, window: frame ? {top: window} : window,
      document, location, URL, URLSearchParams});
    const send = (action, sender = {id: runtime.id}) => {
      let result;
      listener({namespace, action}, sender, reply => { result = structuredClone(reply); });
      return result;
    };
    assert.equal(send('save'), undefined);
    assert.equal(send('read', {id: 'other'}), undefined);
    assert.equal(send('read', {id: runtime.id, tab: {id: 2}}), undefined);
    const result = readWeimobPage(send('read'));
    if (result.status === 'preview') assert.deepEqual(send('ping'), {status: 'ready'});
    assert.equal(document.body.innerHTML, before);
    return result;
  } finally {
    window.close();
  }
}

const couponRow = '<tr data-row-key="001"><td>001</td><td>会员券</td><td><button>编辑</button></td></tr>';
const coupon = '<div class="klein-table-wrapper"><table><thead><tr>' +
  '<th>优惠券 ID</th><th>优惠券名称</th><th>操作</th></tr></thead><tbody>' + couponRow +
  '</tbody></table><ul class="klein-pagination"><li>共 21 条</li></ul></div>';

test('券列表按列名读取可见行，保留前导零，不读取操作栏', () => {
  const hidden = couponRow.replace('<tr ', '<tr aria-hidden="true" ');
  assert.deepEqual(read(coupon.replace(couponRow, hidden + couponRow)), {
    status: 'preview', kind: 'coupon', count: 1, total: 21, complete: false,
    rows: [{id: '001', name: '会员券'}]
  });
});

test('多表、错位、重复、空名称、编号或分页矛盾均不返回部分结果', () => {
  for (const html of [
    coupon + coupon, coupon.replace('操作', '操作</th><th>优惠券名称'),
    coupon.replace('<td>', '<td colspan="2">'), coupon.replace(couponRow, couponRow + couponRow),
    coupon.replace('会员券', '\u200b'), coupon.replace('key="001"', 'key="002"'),
    coupon.replace('共 21 条', ''), coupon.replace('21', '0'), coupon.replace('21', '999999999999999999')
  ]) assert.deepEqual(read(html), {status: 'incomplete'});
});

test('只接受微盟顶层页面，区分登录、遮罩和加载', () => {
  for (const address of [url.replace('https:', 'http:'), url.replace('.com', '.com.invalid'),
    url.replace('master', 'user@master'), url.replace('.com', '.com:8443')]) {
    assert.deepEqual(read(coupon, address), {status: 'WRONG_PAGE'});
  }
  assert.equal(read(coupon, url, true).status, 'WRONG_PAGE');
  assert.equal(read('<table></table>').status, 'WRONG_PAGE');
  for (const path of ['#/login', 'auth/', 'captcha']) assert.equal(read(coupon, url + path).status, 'LOGIN_REQUIRED');
  for (const marker of ['请先登录', '安全验证', '扫码登录', '<input type="password">',
    '<input autocomplete="one-time-code">', '<input placeholder="请输入验证码">']) {
    assert.deepEqual(read(coupon + marker), {status: 'LOGIN_REQUIRED'});
  }
  for (const attribute of ['role="dialog"', 'class="klein-modal-mask"', 'class="klein-drawer-mask"'])
    assert.deepEqual(read(coupon + '<div ' + attribute + '></div>'), {status: 'incomplete'});
  for (const attribute of ['aria-busy="true"', 'class="klein-spin-spinning"'])
    assert.deepEqual(read(coupon + '<div ' + attribute + '></div>'), {status: 'waiting'});
  assert.equal(read(coupon + '<div hidden role="dialog"></div>').status, 'preview');
});

test('网页任务只读生效中且名称唯一的行', () => {
  const tasks = coupon.replace('优惠券 ID', '状态').replace('优惠券名称', '任务名称').replace('>001<', '>生效中<');
  assert.deepEqual(read(tasks).rows, [{id: '001', name: '会员券', state: '生效中'}]);
  assert.equal(read(tasks.replace('生效中', '暂停')).status, 'incomplete');
  assert.equal(read(tasks.replace('</tbody>', '<tr><td>生效中</td><td>会员券</td><td></td></tr></tbody>')).status,
    'incomplete');
});

test('价格按指定商品范围读取并保留原文', () => {
  const products = '<section class="klein-form-item"><label>适用商品</label>' +
    '<label class="klein-radio-wrapper"><input type="radio" checked>指定商品</label>' +
    coupon.replace('优惠券 ID', '价格').replace('优惠券名称', '已选商品')
      .replace('>001<', '>¥1.50<').replace('会员券', '外套') + '</section>';
  assert.deepEqual(read(products).rows, [{id: '001', name: '外套', price: '¥1.50'}]);
  for (const html of [products.replace('指定商品', '全部商品'), products.replace('checked', ''),
    products.replace('¥1.50', '--')]) assert.deepEqual(read(html), {status: 'incomplete'});
});

test('详情要求唯一预览参数、纯文本和完整起止时间', () => {
  const html = '<form><input id="klein-form_title" value="活动">' +
    '<div id="klein-form_chatMsg"><div contenteditable>活动提醒</div></div>' +
    '<div id="klein-form_taskTime"><input placeholder="开始时间" value="09:00">' +
    '<input placeholder="结束时间" value="18:00"></div></form>';
  const address = url + '?preview=true&id=21';
  assert.deepEqual(read(html, address), {status: 'preview', kind: 'web-detail', count: 1, complete: false,
    detail: {id: '21', title: '活动', message: '活动提醒', startTime: '09:00', endTime: '18:00'}});
  for (const invalid of [url, address + '&id=1', address + '&preview=true', address.replace('true', 'false')])
    assert.equal(read(html, invalid).status, 'WRONG_PAGE');
  for (const field of ['活动提醒', '09:00', '18:00', '活动'])
    assert.equal(read(html.replace(field, ''), address).status, 'incomplete');
  assert.equal(read(html.replace('活动提醒', '活动提醒<img>'), address).status, 'incomplete');
});
