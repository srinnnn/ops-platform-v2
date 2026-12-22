import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {collectRapido} from '../extension/rapido-coupon.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const base = 'https://innoadmin.innourl.cn/inno/bonus.php';
const home = base + '?from=pre';
const detail = id => base + '?act=edit&type_id=' + id;
const subject = '<span class="login_brand">三星法绅</span>';
const registration = {internal_scope: 'sit-rapido-review', code: 'GG01', native_id: '19507', name: '微信小程序RD BP'};
const context = {
  tool: 'rapido', operation: 'coupon', brand_id: '842552234f8c9496f6c55ba2359ae221',
  application_id: 'p4-rapido-review', shop_id: registration.internal_scope,
  task_id: 'synthetic', standard_sha256: 'a'.repeat(64), execution_id: 'exec1',
  coupon_state: {capture_sha256: null}, coupon_ids: ['12'],
  collector_identity: {merchant_subject: '三星法绅', expected_shop: registration}
};
function list(id = '12', extra = '') {
  return subject + '<table><thead><tr><th>编号</th><th>发布状态</th><th>操作</th></tr></thead>' +
    '<tbody><tr><td>12345678-YHQ </td><td>已发布</td><td><a href="' + detail(id) +
    '">编辑</a></td></tr></tbody></table>' + extra;
}
const form = subject + '<form><input type="hidden" name="type_id" value="12">' +
  '<input name="account" value="PRIVATE"><input type="hidden" name="token" value="PRIVATE"><table>' +
  '<tr><td class="label">优惠券名称</td><td><input name="type_name" value="测试券"></td></tr>' +
  '<tr><td class="label">优惠券类型</td><td><select><option value="1" selected>满减券</option></select></td></tr>' +
  '<tr><td class="label">订单满</td><td><input value="100"><input value="10"></td></tr>' +
  '<tr><td class="label">有效期类型</td><td><input value="规定时间"></td></tr>' +
  '<tr><td class="label">有效期</td><td><input value="2026-01-01 00:00"><input value="2026-01-31 00:00"></td></tr>' +
  '<tr><td class="label">是否开启自叠加</td><td><label><input type="radio" checked>否</label></td></tr>' +
  '<tr><td class="label">是否与其它券叠加</td><td><span class="btn_rc_rewrite selected">是</span></td></tr>' +
  '<tr><td class="label">分享图片</td><td><label class="addLabel"><img src="https://innoimage.innourl.cn/one.jpg?sig=PRIVATE"></label></td></tr>' +
  '<tr><td class="label">内部字段</td><td><input value="PRIVATE"></td></tr></table><button>保存</button></form>';

function fake({first = list(), last = form, pages = {}, change = {}, checkpoint, allowed = () => true} = {}) {
  const documents = {[home]: first, [detail('12')]: last, ...pages};
  const tabs = new Map([[1, {id: 1, active: true, url: home}]]);
  const visits = [], closed = [], checks = [];
  const controller = new AbortController();
  let guards = 0;
  const browser = {
    permissions: {async contains(grant) {
      assert.deepEqual(grant, {permissions: ['scripting'], origins: ['https://innoadmin.innourl.cn/*']});
      return allowed();
    }},
    tabs: {
      async create({url, active}) {
        assert.equal(active, false);
        assert.equal(tabs.size, 1);
        visits.push(url);
        const tab = {id: 1 + visits.length, url, status: 'complete', active};
        tabs.set(tab.id, tab);
        return tab;
      },
      async get(id) { return tabs.get(id); },
      async remove(id) { assert.notEqual(id, 1); closed.push(id); tabs.delete(id); },
      async query() { checks.push(tabs.size); return [...tabs.values()]; }
    },
    scripting: {async executeScript({target, world, func, args}) {
      assert.equal(world, 'ISOLATED');
      assert.deepEqual(target.frameIds, [0]);
      assert.notEqual(target.tabId, 1);
      const {url} = tabs.get(target.tabId);
      assert.ok(Object.hasOwn(documents, url));
      const {window} = new JSDOM(documents[url], {url});
      const {document, location, HTMLElement} = window;
      try {
        Object.defineProperty(document, 'cookie', {get() { assert.fail('禁止读取凭据'); }});
        Object.defineProperty(HTMLElement.prototype, 'innerText', {get() { return this.textContent; }});
        HTMLElement.prototype.checkVisibility = function () { return !this.closest('[hidden],[style="display:none"]'); };
        HTMLElement.prototype.click = () => assert.fail('禁止点击');
        const original = document.documentElement.outerHTML;
        const result = runInNewContext('(' + func.toString() + ')(...args)', {
          document, location, URL, URLSearchParams, args, getComputedStyle: window.getComputedStyle
        });
        assert.equal(document.documentElement.outerHTML, original);
        return [{frameId: 0, result: structuredClone(result)}];
      } finally {
        window.close();
      }
    }}
  };
  const run = () => collectRapido({browser, context: {...context, ...change}, signal: controller.signal,
    checkpoint: async () => { guards++; return await checkpoint?.(guards); }});
  return {browser, run, controller, visits, closed, checks, tabs};
}

async function rejects(sample, code, closed = true) {
  await assert.rejects(sample.run(), {message: 'RAPIDO_' + code, code: 'RAPIDO_' + code, closed});
  assert.equal(sample.tabs.get(1).active, true);
  if (closed) assert.equal(sample.tabs.size, 1);
}

test('逐页核全后只读冻结券，复用原表格、勾选、金额与有效期口径，逐页关闭并回读', async () => {
  const filters = number => '<script>listTable.filter.page="' + number + '";listTable.filter.page_count="2";' +
    'listTable.filter.from="pre";</script><div>共 2 条记录</div>';
  const second = home + '&page=2';
  const sample = fake({first: list('99', filters(1) + '<a href="javascript:pageLink(3)">下一页</a>'),
    pages: {[second]: list('12', filters(2))}});
  const {packet, closed} = await sample.run();
  assert.equal(closed, true);
  assert.deepEqual(sample.visits, [home, second, detail('12')]);
  assert.deepEqual(sample.closed, [2, 3, 4]);
  assert.deepEqual(sample.checks, [1, 1, 1]);
  assert.equal(packet.task_id, context.task_id);
  assert.equal(packet.standard_sha256, context.standard_sha256);
  assert.equal(packet.collection_complete, true);
  assert.equal(packet.operation, 'coupon');
  assert.deepEqual(packet.platform_identity, {
    version: 1, context_kind: 'MERCHANT_GLOBAL', source_url: detail('12'), subject_selector: '.login_brand',
    subject_count: 1, subject: '三星法绅', coupon_ids: ['12'], expected_shop: registration,
    coupon_shop_scope: 'UNKNOWN', coupon_brand_scope: 'UNKNOWN'
  });
  assert.equal(packet.records.length, 1);
  const record = packet.records[0];
  assert.equal(record.url, detail('12'));
  assert.equal(record.number, '12345678-YHQ');
  assert.equal(record.publicationStatus, '已发布');
  assert.equal(record.fields.优惠券名称, '测试券');
  assert.equal(record.fields.优惠券类型, '满减券');
  assert.equal(record.fields.是否开启自叠加, '否');
  assert.equal(record.fields.是否与其它券叠加, '是');
  assert.equal(record.fields['订单满金额（元）'], '100');
  assert.equal(record.fields['抵扣金额（元）'], '10');
  assert.equal(record.fields['有效期—结束时间'], '2026-01-31 00:00');
  assert.ok(record.pageSchema.some(item => item.label === '订单满'));
  assert.equal(record.fields.分享图片.items[0].url, 'https://innoimage.innourl.cn/one.jpg');
  assert.doesNotMatch(JSON.stringify(packet), /PRIVATE|<input|<form|内部字段|outcome/);
});

test('普通分页不跟随额外参数，多张冻结券按任务顺序返回', async () => {
  const sample = fake({change: {coupon_ids: ['A1', '12']},
    first: list('12', '<a href="?page=2&other=PRIVATE">下页</a>'), pages: {
      [base + '?page=2']: list('A1'), [detail('A1')]: form.replace('value="12"', 'value="A1"')
    }});
  const {packet} = await sample.run();
  assert.deepEqual(packet.records.map(r => r.url), [detail('A1'), detail('12')]);
});

test('列表分段读取保留同一排序与筛选，分页参数或数量变化时不打开券详情', async () => {
  const page=(n,keyword='a',size=1)=>'<script>listTable.filter.page="'+n+'";listTable.filter.page_count="2";'+
    'listTable.filter.page_size="'+size+'";listTable.filter.keyword="'+keyword+'";</script>共 2 条记录';
  const first=list('99',page(1)+'<a href="javascript:pageLink(3)">下一页</a>');
  const second=base+'?keyword=a&page_size=1&page=2';
  await fake({first,pages:{[second]:list('12',page(2))}}).run();
  for(const next of [page(2,'b'),page(2,'a',2),page(2,'a',0),page(2).replace('page_size="1"','page_size="1.1"')]){
    const sample=fake({first,pages:{[second]:list('12',next)}});
    await rejects(sample,'PAGINATION');
    assert.deepEqual(sample.visits,[home,second]);
  }
  await rejects(fake({first:list('12',page(1,'a',2)+'<a href="javascript:pageLink(3)">下一页</a>')}),'PAGINATION');
});

test('明确改变券来源的下一页或落地页不能计入全量，普通链接仍可省略来源',async()=>{
  const from=s=>'<script>listTable.filter.from="'+s+'"</script>';
  await rejects(fake({first:list('99',from('pre')+'<a href="?from=other&page=2">下页</a>'),
    pages:{[base+'?from=other&page=2']:list('12',from('other'))}}),'PAGINATION');
  await rejects(fake({first:list('99','<a href="?page=2">下页</a>'),
    pages:{[base+'?page=2']:list('12',from('other'))}}),'PAGINATION');
});

test('详情只显示券名不得上传，加载期间等到原详情可读才继续',async()=>{
  const partial=form.split('<tr><td class="label">优惠券类型')[0]+'</table></form>';
  await rejects(fake({last:partial}),'INCOMPLETE');
  const sample=fake();
  const execute=sample.browser.scripting.executeScript;
  let details=0;
  sample.browser.scripting.executeScript=async args=>{
    if(args.args[3] && ++details===1){
      const loading=fake({last:partial+'<div aria-busy="true">加载中</div>'});
      await loading.browser.tabs.create({url:detail('12'),active:false});
      return loading.browser.scripting.executeScript({...args,target:{...args.target,tabId:2}});
    }
    return execute(args);
  };
  const read=await sample.run();
  assert.equal(details,2);
  assert.equal(read.packet.records[0].fields.优惠券类型,'满减券');
  assert.deepEqual(sample.visits,[home,detail('12')]);
});

test('任务授权检查明确停止时不继续翻页或提交',async()=>{
  const sample=fake({checkpoint:n=>n!==3});
  await rejects(sample,'CHECKPOINT');
  assert.deepEqual(sample.visits,[home]);
});

test('未获指定域名授权、任务已回传、冻结信息和原商户映射不符时不建页', async () => {
  await rejects(fake({allowed: () => false}), 'PERMISSION');
  for (const change of [{coupon_ids: []}, {coupon_ids: ['12','12']}, {coupon_ids: ['?']}, {brand_id: 'x'},
    {application_id: 'x'}, {operation: 'x'}, {shop_id: 'x'}, {coupon_state: {capture_sha256: 'pending'}},
    {collector_identity: null}, {collector_identity: {...context.collector_identity, expected_shop: {...registration, code:'XX'}}}]) {
    const sample = fake({change});
    await rejects(sample, 'SCOPE');
    assert.equal(sample.visits.length, 0);
  }
});

test('主体、券号或页面归属不唯一即停，不打开未知链接', async () => {
  for (const first of [subject + list(), list().replace(subject,''), list().replace('三星法绅','其他主体'),
    list('12&type_id=12'), list().replace('act=edit','act=save'), list().replace(base, 'https://invalid.example/'),
    list().replace('type_id=12','not_id=12')]) {
    const sample = fake({first});
    await rejects(sample, 'IDENTITY');
    assert.deepEqual(sample.visits, [home]);
  }
  await rejects(fake({last: form.replace('value="12"', 'value="13"')}), 'IDENTITY');
  await rejects(fake({last: form + subject}), 'IDENTITY');
  await rejects(fake({first: list('99')}), 'INCOMPLETE');
  await rejects(fake({last: subject}), 'INCOMPLETE');
});

test('翻页不执行脚本，遇到跳页、重复、总数变化或不完整时不回传', async () => {
  for (const next of ['?page=1','?page=3','?act=save&page=2','javascript:other()', 'https://invalid.example/?page=2']) {
    await rejects(fake({first: list('12','<a href="' + next + '">下页</a>')}), 'PAGINATION');
  }
  await rejects(fake({first: list('12', '<div>总计2条记录</div>')}), 'PAGINATION');
  await rejects(fake({first: list('12', '<a href="?page=2">下页</a>'), pages: {[base+'?page=2']:list('12')}}), 'PAGINATION');
  await rejects(fake({first: list('12', '<div>共2条记录</div><a href="?page=2">下页</a>'),
    pages: {[base+'?page=2']:list('99','<div>共3条记录</div>')}}), 'PAGINATION');
});

test('撤权、超时和停止均保留员工页并清理本次专用页，只暴露稳定错误码', async () => {
  let granted = true;
  const revoked = fake({allowed: () => granted, checkpoint: () => { granted = false; }});
  await rejects(revoked, 'PERMISSION');
  assert.equal(revoked.visits.length, 0);
  const interrupted = fake({allowed: () => granted, checkpoint: n => { if (n === 2) granted = false; }});
  granted = true;
  await rejects(interrupted, 'PERMISSION');
  assert.deepEqual(interrupted.closed, [2]);
  await rejects(fake({checkpoint: n => { if (n === 2) throw Error('PRIVATE'); }}), 'CHECKPOINT');
  const sample = fake({checkpoint: n => { if (n === 2) sample.controller.abort(); }});
  await rejects(sample, 'ABORTED');
  const changed = fake();
  changed.browser.tabs.get = async id => ({id, url: 'https://example.invalid/', status: 'complete'});
  await rejects(changed, 'PAGE');
  const error = fake();
  error.browser.scripting.executeScript = async () => { throw Error('PRIVATE'); };
  await rejects(error, 'PAGE');
});

test('未确认创建或关闭结果禁止报告已关闭', async () => {
  const create = fake();
  create.browser.tabs.create = async () => { throw Error('PRIVATE'); };
  await rejects(create, 'CLOSE', false);
  const stillOpen = fake();
  stillOpen.browser.tabs.remove = async () => {};
  await rejects(stillOpen, 'CLOSE', false);
  const unknown = fake();
  unknown.browser.tabs.query = async () => { throw Error('PRIVATE'); };
  await rejects(unknown, 'CLOSE', false);
  const incomplete = fake();
  incomplete.browser.tabs.query = async () => [{}];
  await rejects(incomplete, 'CLOSE', false);
});

test('只识别明确登录页面，关闭专用页后交还本人登录',async()=>{
  await rejects(fake({first:'<input type="password">'}),'LOGIN');
  const redirect=fake();
  redirect.browser.tabs.get=async id=>({id,url:'https://innoadmin.innourl.cn/inno/login.php',status:'complete'});
  await rejects(redirect,'LOGIN');
  assert.deepEqual(redirect.closed,[2]);
  const failed=fake({first:'<input type="password">'});
  failed.browser.tabs.remove=async()=>{};
  await rejects(failed,'CLOSE',false);
});
